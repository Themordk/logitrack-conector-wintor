/**
 * As views WMS_CLT_* (script 02_views_wms_clt.sql, versão 1.3) e os campos que o conector espera.
 *
 * O assistente e o diagnóstico conferem esta lista contra o banco: view que não foi criada,
 * campo que falta ou veio com o tipo errado aparece antes de virar erro de envio, com o que o
 * campo significa, para a TI ou o consultor do Winthor saberem o que providenciar.
 *
 * `teste` é uma condição barata para ver se a view responde sem varrer o histórico
 * (as views de movimento são sempre lidas por chave ou por janela de data).
 */
/** Versão do script 02 que este conector pede. Muda junto com o script. */
export const VERSAO_VIEWS = '1.3';

export type TipoCampo = 'numero' | 'data';

export interface DefinicaoView {
  nome: string;
  /** Para que o conector usa a view. */
  titulo: string;
  teste: string;
  /** Campo -> o que ele traz. Sem ele, a leitura para ou o documento vai errado. */
  campos: Record<string, string>;
  /** Campos que o script cria e o conector ainda não usa: a falta é só um aviso. */
  extras: Record<string, string>;
  /** Campos em que o tipo errado quebraria a leitura. */
  tipos?: Record<string, TipoCampo>;
}

const CODIGO = 'Código único que o conector usa no WMS';

const CABECALHO_PEDIDO = {
  ORIGEM: 'Se é pedido ou requisição', NUMERO: 'Número no Winthor', CODIGO_ERP: CODIGO, NUMERO_PEDIDO: 'Número que aparece no WMS', PARCEIRO_CODIGO_ERP: 'Cliente do pedido',
  TIPO_SAIDA_CODIGO_ERP: 'Tipo de saída no WMS', DATA_EMISSAO: 'Data do pedido', VALOR_PEDIDO: 'Valor do pedido', ROTA_CODIGO_ERP: 'Rota de entrega', NUMCAR: 'Número da carga', PLACA: 'Placa do veículo',
  VEICULO: 'Veículo', VENDEDOR: 'Vendedor', PRIORIDADE_WINTHOR: 'Prioridade do pedido', POSICAO: 'Situação do pedido no Winthor', QTD_ITENS: 'Quantidade de itens, usada para conferir se todos vieram',
};
const EXTRAS_PEDIDO = { CODIGO_PARCEIRO_ORIGEM: 'Código do cliente no Winthor', ORIGEMPED: 'Canal que gerou o pedido' };

export const VIEWS: DefinicaoView[] = [
  { nome: 'WMS_CLT_TIPOS_MOVIMENTO', titulo: 'Tipos de entrada e de saída', teste: 'ROWNUM <= 1',
    campos: { CODIGO_ERP: CODIGO, DIRECAO: 'Se o tipo é de entrada ou de saída', CODOPER: 'Código da operação no Winthor', DESCRICAO: 'Nome do tipo', REALIZA_CONFERENCIA: 'Se o tipo passa por conferência no depósito' }, extras: {} },
  { nome: 'WMS_CLT_ROTAS', titulo: 'Rotas de entrega', teste: 'ROWNUM <= 1',
    campos: { CODIGO_ERP: CODIGO, CODROTA: 'Código da rota no Winthor', DESCRICAO: 'Nome da rota', ATIVO: 'Se a rota está ativa' }, extras: {} },
  { nome: 'WMS_CLT_GRUPOS', titulo: 'Grupos de produtos (departamentos)', teste: 'ROWNUM <= 1',
    campos: { CODIGO_ERP: CODIGO, CODEPTO: 'Código do departamento no Winthor', DESCRICAO: 'Nome do departamento', ATIVO: 'Se o departamento está ativo' }, extras: {} },
  { nome: 'WMS_CLT_PARCEIROS', titulo: 'Clientes, fornecedores e a própria filial', teste: 'ROWNUM <= 1',
    campos: {
      ORIGEM: 'Se é cliente, fornecedor ou filial', CODIGO_ORIGEM: 'Código no cadastro do Winthor', CODIGO_ERP: CODIGO, TIPO_PARCEIRO: 'Papel do parceiro no WMS',
      CNPJ_CPF: 'CNPJ ou CPF', RAZAO_SOCIAL: 'Razão social', NOME_FANTASIA: 'Nome fantasia', ENDERECO: 'Rua', NUMERO: 'Número do endereço', COMPLEMENTO: 'Complemento do endereço',
      BAIRRO: 'Bairro', CIDADE: 'Cidade', UF: 'Estado', CEP: 'CEP', ROTA_CODIGO_ERP: 'Rota de entrega do cliente', ATIVO: 'Se o cadastro está ativo',
    },
    extras: { TIPO_PESSOA: 'Pessoa física ou jurídica', DT_EXCLUSAO: 'Data de exclusão do cadastro' } },
  { nome: 'WMS_CLT_PRODUTOS', titulo: 'Produtos', teste: 'ROWNUM <= 1',
    campos: {
      CODIGO_ERP: CODIGO, CODPROD: 'Código do produto no Winthor', SKU: 'Código que o operador vê no coletor', DESCRICAO: 'Nome do produto', REFERENCIA: 'Referência do fabricante',
      MARCA: 'Marca', CODEPTO: 'Departamento do produto', GRUPO_CODIGO_ERP: 'Grupo do produto no WMS', FORNECEDOR_CODIGO_ERP: 'Fornecedor do produto', FORNECEDOR_ATIVO: 'Se o fornecedor está ativo',
      TIPO_CONTROLE: 'Se controla lote ou validade', TIPO_SEPARACAO: 'Como o produto é separado', PESO_BRUTO: 'Peso bruto', PESO_LIQUIDO: 'Peso líquido', ATIVO: 'Se o produto está ativo',
    },
    extras: { CODFORNEC: 'Código do fornecedor no Winthor', UNIDADE_VENDA: 'Unidade de venda', NCM: 'Classificação fiscal', DT_EXCLUSAO: 'Data de exclusão do produto' } },
  { nome: 'WMS_CLT_EMBALAGENS', titulo: 'Embalagens e códigos de barras', teste: 'CODPROD = -1',
    campos: {
      CODIGO_ERP: CODIGO, PRODUTO_CODIGO_ERP: 'Produto a que a embalagem pertence', CODPROD: 'Código do produto no Winthor', ORIGEM: 'De qual cadastro a embalagem veio', EAN: 'Código de barras',
      EMBALAGEM: 'Sigla da embalagem', FATOR: 'Quantas unidades vêm na embalagem', PESO_BRUTO: 'Peso bruto da embalagem', PESO_LIQUIDO: 'Peso líquido da embalagem',
    },
    extras: { CODFILIAL_ORIGEM: 'Filial da embalagem', EAN_ORIGEM: 'Código de barras como está no Winthor', DESCRICAO_EMBALAGEM: 'Descrição da embalagem', FATOR_VALIDO: 'Se a quantidade é válida' } },
  { nome: 'WMS_CLT_NFENT', titulo: 'Notas de entrada', teste: 'NUMTRANSENT = -1',
    campos: {
      CODIGO_ERP: CODIGO, NUMTRANSENT: 'Número da transação de entrada', NUMERO_NOTA: 'Número da nota', SERIE: 'Série da nota', CHAVE_NFE: 'Chave da NF-e', DATA_EMISSAO: 'Data de emissão',
      DATA_ENTRADA: 'Data de entrada', CODOPER: 'Operação da nota', TIPO_ENTRADA_CODIGO_ERP: 'Tipo de entrada no WMS', PARCEIRO_CODIGO_ERP: 'Fornecedor ou cliente da nota',
      VALOR_TOTAL_PRODUTOS: 'Valor dos produtos, usado para conferir se todos os itens vieram', VALOR_TOTAL_NOTA: 'Valor total da nota',
      QTD_ITENS: 'Quantidade de itens, usada para conferir se todos vieram', QTD_CODOPER: 'Quantas operações diferentes há na nota', CANCELADA: 'Se a nota foi cancelada',
    },
    extras: { ASSINATURA_ITENS: 'Resumo dos itens; sem ele, o conector relê todos os itens a cada ciclo', ESPECIE: 'Espécie do documento', CODIGO_PARCEIRO_ORIGEM: 'Código do parceiro no Winthor' },
    tipos: { NUMTRANSENT: 'numero', DATA_EMISSAO: 'data', DATA_ENTRADA: 'data', QTD_ITENS: 'numero' } },
  { nome: 'WMS_CLT_NFENT_ITEM', titulo: 'Itens das notas de entrada', teste: 'NUMTRANSENT = -1',
    campos: {
      NUMTRANSENT: 'Número da transação de entrada', CODPROD: 'Código do produto no Winthor', PRODUTO_CODIGO_ERP: 'Produto no WMS', UNIDADE: 'Unidade do item', QUANTIDADE: 'Quantidade do item', VALOR_TOTAL: 'Valor total do item',
    },
    extras: { DOCUMENTO_CODIGO_ERP: 'Nota a que o item pertence', VALOR_UNITARIO: 'Valor unitário' },
    tipos: { NUMTRANSENT: 'numero', QUANTIDADE: 'numero' } },
  { nome: 'WMS_CLT_PEDIDOS', titulo: 'Pedidos de venda e requisições a enviar', teste: 'ROWNUM <= 1',
    campos: CABECALHO_PEDIDO, extras: EXTRAS_PEDIDO, tipos: { NUMERO: 'numero', DATA_EMISSAO: 'data', QTD_ITENS: 'numero' } },
  { nome: 'WMS_CLT_PEDIDOS_TODOS', titulo: 'Pedidos já importados ou faturados, para reenvio e conciliação', teste: "ORIGEM = 'PED' AND NUMERO = -1",
    campos: { ...CABECALHO_PEDIDO, LOCALIZACAOPEDIDO: 'Marca de pedido já importado pelo WMS', DATA_PEDIDO: 'Data em que o pedido foi digitado' }, extras: EXTRAS_PEDIDO,
    tipos: { NUMERO: 'numero', DATA_EMISSAO: 'data', DATA_PEDIDO: 'data', QTD_ITENS: 'numero' } },
  { nome: 'WMS_CLT_PEDIDOS_ITEM', titulo: 'Itens dos pedidos', teste: "ORIGEM = 'PED' AND NUMERO = -1",
    campos: {
      ORIGEM: 'Se é pedido ou requisição', NUMERO: 'Número no Winthor', SEQ: 'Número da linha do item, usado para separar linhas do mesmo produto', CODPROD: 'Código do produto no Winthor', PRODUTO_CODIGO_ERP: 'Produto no WMS', QUANTIDADE: 'Quantidade do item', VALOR_TOTAL: 'Valor total do item',
    },
    extras: { DOCUMENTO_CODIGO_ERP: 'Pedido a que o item pertence', VALOR_UNITARIO: 'Valor unitário' },
    tipos: { NUMERO: 'numero', QUANTIDADE: 'numero', SEQ: 'numero' } },
  { nome: 'WMS_CLT_PEDIDOS_SITUACAO', titulo: 'Cancelamento e mudança dos pedidos', teste: "ORIGEM = 'PED' AND NUMERO = -1",
    campos: {
      ORIGEM: 'Se é pedido ou requisição', NUMERO: 'Número no Winthor', CODIGO_ERP: CODIGO, POSICAO: 'Situação do pedido no Winthor', LOCALIZACAOPEDIDO: 'Marca de pedido já importado pelo WMS',
      DTWMS: 'Quando o pedido foi importado', DTCANCEL: 'Data do cancelamento', CANCELADO: 'Se o pedido foi cancelado', QTD_ITENS: 'Quantidade de itens', ASSINATURA_ITENS: 'Resumo dos itens, usado para perceber mudança no pedido',
    },
    extras: { SOMA_QUANTIDADE: 'Soma das quantidades' },
    tipos: { NUMERO: 'numero' } },
  { nome: 'WMS_CLT_ESTOQUE', titulo: 'Saldo de estoque, para a conciliação', teste: 'ROWNUM <= 1',
    campos: { CODPROD: 'Código do produto no Winthor', PRODUTO_CODIGO_ERP: 'Produto no WMS', DESCRICAO: 'Nome do produto', QUANTIDADE: 'Saldo físico na filial' },
    extras: { RESERVADA: 'Quantidade reservada', BLOQUEADA: 'Quantidade bloqueada' }, tipos: { QUANTIDADE: 'numero' } },
  { nome: 'WMS_CLT_NFSAIDA', titulo: 'Notas fiscais de saída dos pedidos', teste: 'ROWNUM <= 1',
    campos: { CODIGO_ERP: 'Código da nota no WMS', NUMTRANSVENDA: 'Transação da nota no Winthor', PEDIDO_CODIGO_ERP: 'Pedido da nota', NUMERO_PEDIDO: 'Número do pedido', NUMERO_NOTA: 'Número da nota', SERIE: 'Série da nota',
      CHAVE_NFE: 'Chave de acesso', SITUACAO: 'Autorizada, cancelada ou denegada', DATA_SAIDA: 'Data da nota', DATA_CANCELAMENTO: 'Data do cancelamento', AMBIENTE: 'Produção ou homologação da SEFAZ', VALOR_TOTAL: 'Valor da nota' },
    extras: { PROTOCOLO: 'Protocolo de autorização', VALOR_FRETE: 'Valor do frete', QTD_VOLUMES: 'Quantidade de volumes', PESO_BRUTO: 'Peso bruto' },
    tipos: { NUMTRANSVENDA: 'numero', NUMERO_PEDIDO: 'numero', DATA_SAIDA: 'data', DATA_CANCELAMENTO: 'data', VALOR_TOTAL: 'numero' } },
];
