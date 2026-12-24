/**
 * Transformação das linhas das views WMS_CLT_* (cadastros) no formato da API do LogiTrack.
 *
 * Funções puras: recebem a linha do Oracle e devolvem o payload + avisos de saneamento.
 *
 * Princípio: cadastro incompleto NÃO trava a operação. Quando falta um dado que a API exige,
 * o conector usa uma solução segura (abaixo) e registra um aviso para o cliente corrigir no
 * Winthor. Quando o cadastro é corrigido, a nova versão sai sozinha (o conteúdo mudou).
 *
 *   Falta / problema                         Solução segura                      Aviso
 *   CPF/CNPJ ausente ou inválido             identificação técnica (zeros)       PARCEIRO_SEM_DOCUMENTO
 *   endereço, bairro, cidade ou UF           "N/A"                               PARCEIRO_CADASTRO_INCOMPLETO
 *   rota que não existe nas rotas            parceiro sem rota                   PARCEIRO_ROTA_INEXISTENTE
 *   fornecedor do produto ausente/excluído   WTH-INTERNO (a própria filial)      PRODUTO_SEM_FORNECEDOR
 *   grupo que não existe nos grupos          produto sem grupo                   PRODUTO_GRUPO_INEXISTENTE
 *   embalagem com fator <= 0                 embalagem não enviada               EMBALAGEM_FATOR_INVALIDO
 *   produto sem nenhuma embalagem            produto enviado sem código de barras PRODUTO_SEM_EMBALAGEM
 *
 * Fator fracionado (ex.: 0,5 KG) é enviado como está (decisão de 26/10/2026).
 */
import type { Entidade } from '../../motor/contrato.js';

export interface Aviso {
  codigo: string;
  mensagem: string;
}

export interface Mapeado {
  entidade: Entidade;
  codigoErp: string;
  payload: Record<string, unknown>;
  avisos: Aviso[];
}

/** Código interno usado como fornecedor quando o do produto não serve. */
export const PARCEIRO_INTERNO = 'WTH-INTERNO';
/** CNPJ que o LogiTrack trata como "sem documento" (gera chave técnica pelo código). */
export const CNPJ_SEM_DOCUMENTO = '00000000000000';

type Linha = Record<string, unknown>;

export function txt(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

export function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
}

/** Arredonda para no máximo `casas` decimais sem ruído de ponto flutuante. */
export function arredondar(n: number, casas = 6): number {
  const f = 10 ** casas;
  return Math.round((n + Number.EPSILON) * f) / f;
}

// ------------------------------------------------------------------ CPF / CNPJ

function todosIguais(d: string): boolean {
  return /^(\d)\1+$/.test(d);
}

export function cpfValido(d: string): boolean {
  if (!/^\d{11}$/.test(d) || todosIguais(d)) return false;
  const dv = (base: string, pesoInicial: number) => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (pesoInicial - i);
    const r = (soma * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(d.slice(0, 9), 10) === Number(d[9]) && dv(d.slice(0, 10), 11) === Number(d[10]);
}

export function cnpjValido(d: string): boolean {
  if (!/^\d{14}$/.test(d) || todosIguais(d)) return false;
  const dv = (base: string) => {
    const pesos = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const soma = [...base].reduce((a, c, i) => a + Number(c) * pesos[i]!, 0);
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(d.slice(0, 12)) === Number(d[12]) && dv(d.slice(0, 13)) === Number(d[13]);
}

// ------------------------------------------------------------------ tipos, rotas, grupos

export function mapearTipoMovimento(l: Linha): Mapeado {
  const codigoErp = txt(l.CODIGO_ERP)!;
  const saida = txt(l.DIRECAO) === 'SAIDA';
  const descricao = txt(l.DESCRICAO) ?? codigoErp;
  return saida
    ? { entidade: 'tipo_saida', codigoErp, avisos: [], payload: { codigo_erp: codigoErp, descricao, realiza_conferencia: Number(l.REALIZA_CONFERENCIA ?? 1) === 1, ativo: true } }
    : { entidade: 'tipo_entrada', codigoErp, avisos: [], payload: { codigo_erp: codigoErp, descricao, ativo: true } };
}

function mapearSimples(entidade: 'rota' | 'grupo', l: Linha, campoCodigo: string, rotulo: string): Mapeado {
  const codigoErp = txt(l.CODIGO_ERP)!;
  const avisos: Aviso[] = [];
  let descricao = txt(l.DESCRICAO);
  if (!descricao) {
    descricao = `${rotulo} ${txt(l[campoCodigo]) ?? codigoErp}`;
    avisos.push({ codigo: `${entidade.toUpperCase()}_SEM_DESCRICAO`, mensagem: `${rotulo} ${txt(l[campoCodigo])} sem descrição no Winthor; enviada como "${descricao}".` });
  }
  return { entidade, codigoErp, avisos, payload: { codigo_erp: codigoErp, descricao, ativo: Number(l.ATIVO ?? 1) === 1 } };
}

export const mapearRota = (l: Linha) => mapearSimples('rota', l, 'CODROTA', 'Rota');
export const mapearGrupo = (l: Linha) => mapearSimples('grupo', l, 'CODEPTO', 'Grupo');

// ------------------------------------------------------------------ parceiros

const ROTULO_ORIGEM: Record<string, string> = { CLI: 'Cliente', FORN: 'Fornecedor', INTERNO: 'Filial' };

export function mapearParceiro(l: Linha, rotasExistentes: ReadonlySet<string>): Mapeado {
  const codigoErp = txt(l.CODIGO_ERP)!;
  const origem = txt(l.ORIGEM) ?? '';
  const quem = `${ROTULO_ORIGEM[origem] ?? 'Parceiro'} ${txt(l.CODIGO_ORIGEM) ?? codigoErp}`;
  const avisos: Aviso[] = [];

  const doc = (txt(l.CNPJ_CPF) ?? '').replace(/\D/g, '');
  let cnpj = doc;
  if (!(cpfValido(doc) || cnpjValido(doc))) {
    cnpj = CNPJ_SEM_DOCUMENTO;
    avisos.push({
      codigo: 'PARCEIRO_SEM_DOCUMENTO',
      mensagem: `${quem} ${doc ? 'com CPF/CNPJ inválido' : 'sem CPF/CNPJ'} no Winthor; enviado com identificação técnica pelo código.`,
    });
  }

  const faltando: string[] = [];
  const obrig = (valor: unknown, nome: string) => {
    const v = txt(valor);
    if (!v) faltando.push(nome);
    return v ?? 'N/A';
  };
  const razaoSocial = txt(l.RAZAO_SOCIAL) ?? txt(l.NOME_FANTASIA) ?? quem;
  if (!txt(l.RAZAO_SOCIAL)) faltando.push('razão social');
  const endereco = obrig(l.ENDERECO, 'endereço');
  const bairro = obrig(l.BAIRRO, 'bairro');
  const cidade = obrig(l.CIDADE, 'cidade');
  let uf = txt(l.UF)?.toUpperCase();
  if (!uf || !/^[A-Z]{2}$/.test(uf)) {
    faltando.push('UF');
    uf = 'N/A';
  }
  if (faltando.length) {
    avisos.push({ codigo: 'PARCEIRO_CADASTRO_INCOMPLETO', mensagem: `${quem} sem ${faltando.join(', ')} no Winthor; enviado como "N/A".` });
  }

  let rota = txt(l.ROTA_CODIGO_ERP);
  if (rota && !rotasExistentes.has(rota)) {
    avisos.push({ codigo: 'PARCEIRO_ROTA_INEXISTENTE', mensagem: `${quem} aponta para a rota ${rota}, que não existe nas rotas de expedição; enviado sem rota.` });
    rota = undefined;
  }

  return {
    entidade: 'parceiro',
    codigoErp,
    avisos,
    payload: {
      codigo_erp: codigoErp,
      cnpj,
      razao_social: razaoSocial,
      nome_fantasia: txt(l.NOME_FANTASIA),
      endereco,
      numero: txt(l.NUMERO),
      complemento: txt(l.COMPLEMENTO),
      bairro,
      cidade,
      estado: uf,
      cep: txt(l.CEP),
      tipo_parceiro: txt(l.TIPO_PARCEIRO) === 'FORNECEDOR' ? 'FORNECEDOR' : 'CLIENTE',
      rota_codigo_erp: rota,
      ativo: Number(l.ATIVO ?? 1) === 1,
    },
  };
}

// ------------------------------------------------------------------ produtos + embalagens

export interface ContextoProduto {
  gruposExistentes: ReadonlySet<string>;
  parceirosExistentes: ReadonlySet<string>;
}

export function mapearProduto(l: Linha, embalagens: Linha[], ctx: ContextoProduto): Mapeado {
  const codigoErp = txt(l.CODIGO_ERP)!;
  const quem = `Produto ${txt(l.CODPROD) ?? codigoErp}`;
  const avisos: Aviso[] = [];

  let descricao = txt(l.DESCRICAO);
  if (!descricao) {
    descricao = quem.toUpperCase();
    avisos.push({ codigo: 'PRODUTO_SEM_DESCRICAO', mensagem: `${quem} sem descrição no Winthor; enviado como "${descricao}".` });
  }

  const fornecedor = txt(l.FORNECEDOR_CODIGO_ERP);
  let parceiro = fornecedor;
  if (!fornecedor || Number(l.FORNECEDOR_ATIVO) !== 1 || !ctx.parceirosExistentes.has(fornecedor)) {
    parceiro = PARCEIRO_INTERNO;
    avisos.push({
      codigo: 'PRODUTO_SEM_FORNECEDOR',
      mensagem: `${quem} ${fornecedor ? `com fornecedor ${fornecedor} excluído ou inexistente` : 'sem fornecedor'} no Winthor; enviado com o fornecedor ${PARCEIRO_INTERNO}.`,
    });
  }

  let grupo = txt(l.GRUPO_CODIGO_ERP);
  if (grupo && !ctx.gruposExistentes.has(grupo)) {
    avisos.push({ codigo: 'PRODUTO_GRUPO_INEXISTENTE', mensagem: `${quem} aponta para o grupo ${grupo}, que não existe; enviado sem grupo.` });
    grupo = undefined;
  }

  const embs: Record<string, unknown>[] = [];
  for (const e of embalagens) {
    const fator = num(e.FATOR);
    const ean = txt(e.EAN);
    if (!ean) continue;
    if (fator === undefined || fator <= 0) {
      avisos.push({ codigo: 'EMBALAGEM_FATOR_INVALIDO', mensagem: `${quem}: embalagem ${ean} (${txt(e.EMBALAGEM) ?? '?'}) com fator ${fator ?? 'vazio'}; não enviada.` });
      continue;
    }
    embs.push({
      codigo_erp: txt(e.CODIGO_ERP),
      ean,
      fator: arredondar(fator),
      embalagem: (txt(e.EMBALAGEM) ?? 'UN').toUpperCase(),
      peso_bruto: num(e.PESO_BRUTO),
      peso_liquido: num(e.PESO_LIQUIDO),
      ativo: true,
    });
  }
  embs.sort((a, b) => Number(a.fator) - Number(b.fator) || String(a.ean).localeCompare(String(b.ean)));
  if (embs.length === 0) {
    avisos.push({ codigo: 'PRODUTO_SEM_EMBALAGEM', mensagem: `${quem} sem nenhuma embalagem com código de barras; o operador não conseguirá bipar o produto.` });
  }

  return {
    entidade: 'produto',
    codigoErp,
    avisos,
    payload: {
      codigo_erp: codigoErp,
      sku: txt(l.SKU) ?? txt(l.CODPROD) ?? codigoErp,
      descricao,
      referencia: txt(l.REFERENCIA) ?? txt(l.CODPROD) ?? codigoErp,
      marca: txt(l.MARCA),
      parceiro_codigo_erp: parceiro,
      grupo_codigo_erp: grupo,
      tipo_controle: txt(l.TIPO_CONTROLE) ?? 'UNIDADE',
      tipo_separacao: txt(l.TIPO_SEPARACAO) ?? 'FRACIONADO',
      peso_bruto: num(l.PESO_BRUTO),
      peso_liquido: num(l.PESO_LIQUIDO),
      ativo: Number(l.ATIVO ?? 1) === 1,
      embalagens: embs,
    },
  };
}
