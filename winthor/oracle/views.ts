/**
 * As views WMS_CLT_* (script 02_views_wms_clt.sql, versão 1.2) e as colunas que o conector espera.
 * O diagnóstico confere esta lista contra o banco: se alguém alterar uma view e remover
 * uma coluna, o problema aparece antes de virar erro de envio.
 *
 * `teste` é uma condição barata para medir se a view responde sem varrer o histórico
 * (as views de movimento são sempre lidas por chave ou por janela de data).
 */
export interface DefinicaoView {
  nome: string;
  colunas: string[];
  teste: string;
}

export const VIEWS: DefinicaoView[] = [
  { nome: 'WMS_CLT_TIPOS_MOVIMENTO', teste: 'ROWNUM <= 1',
    colunas: ['CODIGO_ERP', 'DIRECAO', 'CODOPER', 'DESCRICAO', 'REALIZA_CONFERENCIA'] },
  { nome: 'WMS_CLT_ROTAS', teste: 'ROWNUM <= 1',
    colunas: ['CODIGO_ERP', 'CODROTA', 'DESCRICAO', 'ATIVO'] },
  { nome: 'WMS_CLT_GRUPOS', teste: 'ROWNUM <= 1',
    colunas: ['CODIGO_ERP', 'CODEPTO', 'DESCRICAO', 'ATIVO'] },
  { nome: 'WMS_CLT_PARCEIROS', teste: 'ROWNUM <= 1',
    colunas: ['ORIGEM', 'CODIGO_ORIGEM', 'CODIGO_ERP', 'TIPO_PARCEIRO', 'TIPO_PESSOA', 'CNPJ_CPF', 'RAZAO_SOCIAL',
      'NOME_FANTASIA', 'ENDERECO', 'NUMERO', 'COMPLEMENTO', 'BAIRRO', 'CIDADE', 'UF', 'CEP', 'ROTA_CODIGO_ERP',
      'ATIVO', 'DT_EXCLUSAO'] },
  { nome: 'WMS_CLT_PRODUTOS', teste: 'ROWNUM <= 1',
    colunas: ['CODIGO_ERP', 'CODPROD', 'SKU', 'DESCRICAO', 'REFERENCIA', 'MARCA', 'CODEPTO', 'GRUPO_CODIGO_ERP',
      'CODFORNEC', 'FORNECEDOR_CODIGO_ERP', 'FORNECEDOR_ATIVO', 'TIPO_CONTROLE', 'TIPO_SEPARACAO', 'UNIDADE_VENDA',
      'PESO_BRUTO', 'PESO_LIQUIDO', 'NCM', 'ATIVO', 'DT_EXCLUSAO'] },
  { nome: 'WMS_CLT_EMBALAGENS', teste: 'CODPROD = -1',
    colunas: ['CODIGO_ERP', 'PRODUTO_CODIGO_ERP', 'CODPROD', 'ORIGEM', 'CODFILIAL_ORIGEM', 'EAN', 'EAN_ORIGEM',
      'EMBALAGEM', 'DESCRICAO_EMBALAGEM', 'FATOR', 'FATOR_VALIDO', 'PESO_BRUTO', 'PESO_LIQUIDO'] },
  { nome: 'WMS_CLT_NFENT', teste: 'NUMTRANSENT = -1',
    colunas: ['CODIGO_ERP', 'NUMTRANSENT', 'NUMERO_NOTA', 'SERIE', 'CHAVE_NFE', 'ESPECIE', 'DATA_EMISSAO',
      'DATA_ENTRADA', 'CODOPER', 'TIPO_ENTRADA_CODIGO_ERP', 'CODIGO_PARCEIRO_ORIGEM', 'PARCEIRO_CODIGO_ERP',
      'VALOR_TOTAL_PRODUTOS', 'VALOR_TOTAL_NOTA', 'QTD_ITENS', 'QTD_CODOPER', 'CANCELADA'] },
  { nome: 'WMS_CLT_NFENT_ITEM', teste: 'NUMTRANSENT = -1',
    colunas: ['DOCUMENTO_CODIGO_ERP', 'NUMTRANSENT', 'CODPROD', 'PRODUTO_CODIGO_ERP', 'UNIDADE', 'QUANTIDADE',
      'VALOR_UNITARIO', 'VALOR_TOTAL'] },
  { nome: 'WMS_CLT_PEDIDOS', teste: 'ROWNUM <= 1',
    colunas: ['ORIGEM', 'NUMERO', 'CODIGO_ERP', 'NUMERO_PEDIDO', 'CODIGO_PARCEIRO_ORIGEM', 'PARCEIRO_CODIGO_ERP',
      'TIPO_SAIDA_CODIGO_ERP', 'DATA_EMISSAO', 'VALOR_PEDIDO', 'ROTA_CODIGO_ERP', 'NUMCAR', 'PLACA', 'VEICULO',
      'VENDEDOR', 'PRIORIDADE_WINTHOR', 'POSICAO', 'ORIGEMPED', 'QTD_ITENS'] },
  { nome: 'WMS_CLT_PEDIDOS_ITEM', teste: "ORIGEM = 'PED' AND NUMERO = -1",
    colunas: ['ORIGEM', 'NUMERO', 'DOCUMENTO_CODIGO_ERP', 'SEQ', 'CODPROD', 'PRODUTO_CODIGO_ERP', 'QUANTIDADE',
      'VALOR_UNITARIO', 'VALOR_TOTAL'] },
  { nome: 'WMS_CLT_PEDIDOS_SITUACAO', teste: "ORIGEM = 'PED' AND NUMERO = -1",
    colunas: ['ORIGEM', 'NUMERO', 'CODIGO_ERP', 'POSICAO', 'LOCALIZACAOPEDIDO', 'DTWMS', 'DTCANCEL', 'CANCELADO',
      'QTD_ITENS', 'SOMA_QUANTIDADE', 'ASSINATURA_ITENS'] },
];
