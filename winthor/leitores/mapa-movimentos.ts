/**
 * Transformação das views de movimento (WMS_CLT_PEDIDOS, _PEDIDOS_ITEM, _NFENT, _NFENT_ITEM)
 * no formato da API do LogiTrack (documentos-saida e documentos-entrada).
 *
 * Funções puras. Diferente dos cadastros, documento com problema NÃO vai com "solução
 * segura": ou ele está completo e correto, ou fica retido com uma pendência para uma pessoa
 * olhar. Um pedido errado no WMS vira separação errada.
 *
 *   Problema                                        Resultado                   Pendência
 *   pedido/NF sem itens                             retido                      DOCUMENTO_SEM_ITENS
 *   item com quantidade <= 0 ou não numérica        retido                      ITEM_QUANTIDADE_INVALIDA
 *   NF com operações (CODOPER) misturadas           retida                      NF_OPERACOES_MISTURADAS
 *   NF sem parceiro ou tipo de entrada              retida                      DOCUMENTO_INCOMPLETO
 *   itens lidos não batem com o cabeçalho           retido, lê de novo          LEITURA_INCOMPLETA
 *
 * Pedido: cada linha do Winthor vai separada, com o seu código (produto + NUMSEQ). Duas linhas do
 * mesmo produto, como uma vendida e uma bonificada, continuam sendo duas no WMS, e o corte saberá
 * em qual descontar. Requisição e nota não têm número de linha estável: somam por produto.
 */
import { arredondar, num, txt } from './mapa-cadastros.js';

import { diferencasItens, quantidadesPorProduto } from '../../motor/itens.js';

export { diferencasItens, quantidadesPorProduto };

type Linha = Record<string, unknown>;

export interface Pendencia {
  codigo: string;
  mensagem: string;
}

export interface DocumentoMapeado {
  entidade: 'documento_saida' | 'documento_entrada';
  codigoErp: string;
  /** PED, REQ ou NFE. */
  origem: 'PED' | 'REQ' | 'NFE';
  numero: number;
  payload: Record<string, unknown>;
  /** Linhas de itens (para o limite de linhas por requisição). */
  linhas: number;
  /** Preenchido = NÃO enviar; registrar a pendência. */
  pendencia: Pendencia | null;
}

export interface ItemConsolidado {
  /** Código da linha no Winthor; só em pedido. */
  codigo_item_erp?: string;
  produto_codigo_erp: string;
  quantidade: number;
  valor_total: number;
}

/** Soma as linhas por produto, na ordem em que cada produto apareceu primeiro. */
export function consolidarItens(linhas: Linha[]): { itens: ItemConsolidado[]; problema: string | null } {
  const mapa = new Map<string, ItemConsolidado>();
  let problema: string | null = null;
  for (const l of linhas) {
    const produto = txt(l.PRODUTO_CODIGO_ERP);
    const qtd = num(l.QUANTIDADE);
    if (!produto) { problema ??= 'item sem produto'; continue; }
    if (qtd === undefined) { problema ??= `${produto} com quantidade vazia`; continue; }
    const vt = num(l.VALOR_TOTAL) ?? 0;
    const atual = mapa.get(produto);
    if (atual) {
      atual.quantidade = arredondar(atual.quantidade + qtd);
      atual.valor_total = arredondar(atual.valor_total + vt, 2);
    } else {
      mapa.set(produto, { produto_codigo_erp: produto, quantidade: arredondar(qtd), valor_total: arredondar(vt, 2) });
    }
  }
  for (const it of mapa.values()) {
    if (!(it.quantidade > 0)) problema ??= `${it.produto_codigo_erp} com quantidade ${it.quantidade}`;
  }
  return { itens: [...mapa.values()], problema };
}

/**
 * Uma linha por linha do pedido. Se algum código faltar ou repetir, volta à soma por produto:
 * melhor um pedido certo e somado do que recusado.
 */
export function itensDoPedido(linhas: Linha[]): { itens: ItemConsolidado[]; problema: string | null } {
  const somado = consolidarItens(linhas);
  if (somado.problema) return somado;
  const itens: ItemConsolidado[] = [];
  const vistos = new Set<string>();
  for (const l of linhas) {
    const produto = txt(l.PRODUTO_CODIGO_ERP)!;
    const seq = num(l.SEQ);
    const quantidade = arredondar(num(l.QUANTIDADE) ?? 0);
    if (quantidade === 0) continue; // linha zerada pelo corte, com outra do mesmo produto valendo
    if (quantidade < 0) return { itens: somado.itens, problema: `${produto} com quantidade ${quantidade}` };
    const codigo = `${num(l.CODPROD) ?? produto}-${seq}`;
    if (seq === undefined || vistos.has(codigo)) return somado;
    vistos.add(codigo);
    itens.push({ codigo_item_erp: codigo, produto_codigo_erp: produto, quantidade, valor_total: arredondar(num(l.VALOR_TOTAL) ?? 0, 2) });
  }
  return { itens, problema: null };
}

type ItemDoc = { produto_codigo_erp: string; quantidade: number; codigo_item_erp?: string };

/** Diferenças de itens entre o que o WMS tem e o que o Winthor mostra agora. */
export function mudancasNosItens(doWms: ItemDoc[], doWinthor: ItemDoc[]): string[] {
  // Documento enviado por versão anterior do conector não tem código de linha: compara por produto.
  const porLinha = [...doWms, ...doWinthor].every((i) => i.codigo_item_erp);
  const mapa = (itens: ItemDoc[]) => quantidadesPorProduto(itens.map((i) => ({ produto: porLinha ? `${i.produto_codigo_erp} linha ${i.codigo_item_erp!.split('-').pop()}` : i.produto_codigo_erp, quantidade: Number(i.quantidade) })));
  return diferencasItens(mapa(doWms), mapa(doWinthor), { esperado: 'WMS', encontrado: 'Winthor' });
}

/** Mudanças do cabeçalho que obrigam a refazer o documento. Observação, vendedor e valor não obrigam. */
export function mudancasNoCabecalho(aceito: Record<string, unknown>, atual: Record<string, unknown>): string[] {
  const campos: [string, string][] = [['parceiro_codigo_erp', 'cliente'], ['tipo_saida_codigo_erp', 'tipo de saída'], ['rota_codigo_erp', 'rota']];
  return campos.filter(([c]) => (aceito[c] ?? null) !== (atual[c] ?? null)).map(([c, nome]) => `${nome}: WMS ${String(aceito[c] ?? 'nenhum')}, Winthor ${String(atual[c] ?? 'nenhum')}`);
}

export function dataIso(v: unknown): string | undefined {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  const t = txt(v);
  if (!t) return undefined;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Confere se vieram todos os itens que o cabeçalho diz ter (null = confere ou não há como saber). */
export function leituraIncompleta(cab: Linha, linhas: Linha[], campoValor?: string): string | null {
  const esperado = num(cab.QTD_ITENS);
  if (esperado !== undefined && esperado !== linhas.length) return `o Winthor informa ${esperado} item(ns) e a leitura trouxe ${linhas.length}`;
  const total = campoValor ? num(cab[campoValor]) : undefined;
  if (total !== undefined && linhas.length > 0) {
    const soma = linhas.reduce((s, l) => s + (num(l.VALOR_TOTAL) ?? 0), 0);
    // Cada linha chega arredondada em centavos: tolerância de meio centavo por item.
    if (Math.abs(soma - total) > 0.005 * linhas.length + 0.01) return `o valor dos itens (${soma.toFixed(2)}) não bate com o do cabeçalho (${total.toFixed(2)})`;
  }
  return null;
}

// ------------------------------------------------------------------ pedidos e requisições

/** Texto de carga/prioridade em `observacao` até o gateway aceitar campos próprios. */
function observacaoPedido(cab: Linha): string | undefined {
  const partes: string[] = [];
  const numcar = num(cab.NUMCAR);
  if (numcar !== undefined && numcar > 0) partes.push(`CARGA ${numcar}`);
  const placa = txt(cab.PLACA);
  if (placa) partes.push(`PLACA ${placa}`);
  const prio = num(cab.PRIORIDADE_WINTHOR);
  if (prio !== undefined) partes.push(`PRIORIDADE ${prio}`);
  return partes.length ? partes.join(' · ') : undefined;
}

export function mapearPedido(cab: Linha, linhasItens: Linha[]): DocumentoMapeado {
  const origem = txt(cab.ORIGEM) === 'REQ' ? 'REQ' : 'PED';
  const codigoErp = txt(cab.CODIGO_ERP) ?? '';
  const numero = num(cab.NUMERO) ?? num(cab.NUMERO_PEDIDO) ?? 0;
  const { itens, problema } = origem === 'PED' ? itensDoPedido(linhasItens) : consolidarItens(linhasItens);
  const veiculo = [txt(cab.VEICULO), txt(cab.PLACA)].filter(Boolean).join(' / ');

  const payload: Record<string, unknown> = {
    codigo_erp: codigoErp,
    numero_pedido: num(cab.NUMERO_PEDIDO) ?? numero,
    parceiro_codigo_erp: txt(cab.PARCEIRO_CODIGO_ERP),
    tipo_saida_codigo_erp: txt(cab.TIPO_SAIDA_CODIGO_ERP),
    data_emissao: dataIso(cab.DATA_EMISSAO),
    valor_pedido: arredondar(num(cab.VALOR_PEDIDO) ?? 0, 2),
    itens: itens.map((i) => ({
      ...(i.codigo_item_erp ? { codigo_item_erp: i.codigo_item_erp } : {}),
      produto_codigo_erp: i.produto_codigo_erp,
      quantidade: i.quantidade,
      valor_unit: i.quantidade > 0 ? arredondar(i.valor_total / i.quantidade, 6) : 0,
      valor_total: i.valor_total,
    })),
  };
  const rota = txt(cab.ROTA_CODIGO_ERP);
  if (rota) payload.rota_codigo_erp = rota;
  const obs = observacaoPedido(cab);
  if (obs) payload.observacao = obs;
  if (veiculo) payload.transportador = veiculo.slice(0, 150);
  const vendedor = txt(cab.VENDEDOR);
  if (vendedor) payload.vendedor = vendedor.slice(0, 150);

  const faltaItem = leituraIncompleta(cab, linhasItens);
  const rotulo = origem === 'REQ' ? `Requisição ${numero}` : `Pedido ${numero}`;
  let pendencia: Pendencia | null = null;
  if (!payload.parceiro_codigo_erp || !payload.tipo_saida_codigo_erp || !payload.data_emissao || !codigoErp) {
    pendencia = { codigo: 'DOCUMENTO_INCOMPLETO', mensagem: `${rotulo}: falta cliente, tipo de saída ou data de emissão no Winthor; não enviado.` };
  } else if (faltaItem) {
    pendencia = { codigo: 'LEITURA_INCOMPLETA', mensagem: `${rotulo}: ${faltaItem}; não enviado. O conector lê de novo sozinho.` };
  } else if (itens.length === 0) {
    pendencia = { codigo: 'DOCUMENTO_SEM_ITENS', mensagem: `${rotulo} sem itens no Winthor; não enviado.` };
  } else if (problema) {
    pendencia = { codigo: 'ITEM_QUANTIDADE_INVALIDA', mensagem: `${rotulo}: ${problema}; não enviado.` };
  }
  return { entidade: 'documento_saida', codigoErp, origem, numero, payload, linhas: itens.length, pendencia };
}

// ------------------------------------------------------------------ NF de entrada

export function mapearNfEntrada(cab: Linha, linhasItens: Linha[]): DocumentoMapeado {
  const codigoErp = txt(cab.CODIGO_ERP) ?? '';
  const numero = num(cab.NUMTRANSENT) ?? 0;
  const { itens, problema } = consolidarItens(linhasItens);
  const numeroNota = txt(cab.NUMERO_NOTA) ?? '';
  const serie = txt(cab.SERIE);
  const payload: Record<string, unknown> = {
    codigo_erp: codigoErp,
    // O WMS não aceita duas notas com o mesmo número para o mesmo fornecedor: a série entra no número.
    numero_nota: serie ? `${numeroNota}-${serie}` : numeroNota,
    parceiro_codigo_erp: txt(cab.PARCEIRO_CODIGO_ERP),
    tipo_entrada_codigo_erp: txt(cab.TIPO_ENTRADA_CODIGO_ERP),
    data_emissao: dataIso(cab.DATA_EMISSAO),
    data_entrada: dataIso(cab.DATA_ENTRADA),
    valor_total_produtos: arredondar(num(cab.VALOR_TOTAL_PRODUTOS) ?? 0, 2),
    valor_total_nota: arredondar(num(cab.VALOR_TOTAL_NOTA) ?? 0, 2),
    itens: itens.map((i) => ({
      produto_codigo_erp: i.produto_codigo_erp,
      quantidade: i.quantidade,
      valor_unidade: i.quantidade > 0 ? arredondar(i.valor_total / i.quantidade, 6) : 0,
      valor_total: i.valor_total,
    })),
  };
  const chave = txt(cab.CHAVE_NFE);
  if (chave && /^\d{44}$/.test(chave)) payload.chave_nfe = chave;

  const faltaItem = leituraIncompleta(cab, linhasItens, 'VALOR_TOTAL_PRODUTOS');
  const rotulo = `NF ${payload.numero_nota} (transação ${numero})`;
  let pendencia: Pendencia | null = null;
  if ((num(cab.QTD_CODOPER) ?? 1) > 1) {
    pendencia = { codigo: 'NF_OPERACOES_MISTURADAS', mensagem: `${rotulo}: itens com tipos de operação diferentes (CODOPER) na mesma nota; não enviada. Conferir o lançamento no Winthor.` };
  } else if (!numeroNota || !payload.parceiro_codigo_erp || !payload.tipo_entrada_codigo_erp || !payload.data_emissao || !payload.data_entrada || !codigoErp) {
    pendencia = { codigo: 'DOCUMENTO_INCOMPLETO', mensagem: `${rotulo}: falta número, fornecedor, tipo de entrada ou datas no Winthor; não enviada.` };
  } else if (faltaItem) {
    pendencia = { codigo: 'LEITURA_INCOMPLETA', mensagem: `${rotulo}: ${faltaItem}; não enviada. O conector lê de novo sozinho.` };
  } else if (itens.length === 0) {
    pendencia = { codigo: 'DOCUMENTO_SEM_ITENS', mensagem: `${rotulo} sem itens ativos no Winthor; não enviada.` };
  } else if (problema) {
    pendencia = { codigo: 'ITEM_QUANTIDADE_INVALIDA', mensagem: `${rotulo}: ${problema}; não enviada.` };
  }
  return { entidade: 'documento_entrada', codigoErp, origem: 'NFE', numero, payload, linhas: itens.length, pendencia };
}

/** "WTH-PED-123" -> { origem: 'PED', numero: 123 }. */
export function origemDoCodigo(codigoErp: string): { origem: 'PED' | 'REQ' | 'NFE'; numero: number } | null {
  const m = /^WTH-(PED|REQ|NFE)-(\d+)$/.exec(codigoErp);
  return m ? { origem: m[1] as 'PED' | 'REQ' | 'NFE', numero: Number(m[2]) } : null;
}
