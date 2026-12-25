/**
 * Catálogo de motivos de erro do conector.
 *
 * Todo item que para na fila (quarentena) ou volta para nova tentativa carrega um destes
 * códigos. A mensagem é em português e diz QUEM corrige — é o que aparece para o
 * cliente e no pacote de suporte.
 */

export type Responsavel = 'cadastro_cliente' | 'supervisor' | 'ti_cliente' | 'suporte_logitrack';

export interface DefinicaoErro {
  codigo: string;
  mensagem: string;
  responsavel: Responsavel;
  /** true = o conector tenta de novo sozinho; false = fica parado até alguém agir. */
  transitorio: boolean;
}

const lista: DefinicaoErro[] = [
  // --- Falhas temporárias (nova tentativa automática) ---
  { codigo: 'REDE_INDISPONIVEL', mensagem: 'Sem conexão com o LogiTrack (rede ou internet).', responsavel: 'ti_cliente', transitorio: true },
  { codigo: 'TEMPO_ESGOTADO', mensagem: 'O LogiTrack não respondeu a tempo.', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'GATEWAY_INDISPONIVEL', mensagem: 'LogiTrack fora do ar ou sobrecarregado; envios pausados e retomados sozinhos.', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'LIMITE_DE_TAXA', mensagem: 'O LogiTrack pediu para reduzir o ritmo (HTTP 429).', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'DOCUMENTO_EM_USO', mensagem: 'Documento em uso por um operador no WMS; nova tentativa em instantes.', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'CANCELAMENTO_EM_ANDAMENTO', mensagem: 'O WMS ainda está cancelando a versão anterior; a nova vai em seguida.', responsavel: 'supervisor', transitorio: true },
  { codigo: 'ERRO_TEMPORARIO_BANCO', mensagem: 'Erro temporário no banco do LogiTrack.', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'ERRO_INTERNO_CONECTOR', mensagem: 'Erro inesperado no conector durante o envio; nova tentativa automática.', responsavel: 'suporte_logitrack', transitorio: true },
  { codigo: 'RESPOSTA_INVALIDA', mensagem: 'Resposta inesperada do LogiTrack (possível proxy ou página de erro no caminho).', responsavel: 'ti_cliente', transitorio: true },

  // --- Configuração / acesso (bloqueia o envio inteiro) ---
  { codigo: 'CHAVE_API_INVALIDA', mensagem: 'A API Key foi recusada pelo LogiTrack (ausente, trocada ou integração desativada). Envios parados.', responsavel: 'suporte_logitrack', transitorio: false },

  // --- Dados (quarentena; sai sozinho quando o registro muda no Winthor) ---
  { codigo: 'DEPENDENCIA_AUSENTE', mensagem: 'Depende de um cadastro que ainda não foi aceito pelo LogiTrack.', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'REFERENCIA_NAO_ENCONTRADA', mensagem: 'O LogiTrack não encontrou um cadastro citado (parceiro, produto, tipo ou rota).', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'CAMPOS_OBRIGATORIOS', mensagem: 'Faltam campos obrigatórios no cadastro do Winthor.', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'ITENS_INVALIDOS', mensagem: 'Um ou mais itens do documento foram recusados; o documento inteiro não foi gravado.', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'PRODUTO_INATIVO', mensagem: 'O documento cita produto inativo no LogiTrack.', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'ID_ALTERACAO_CONFLITO', mensagem: 'Já existe uma alteração com este identificador e conteúdo diferente.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'CANCELAMENTO_RECUSADO', mensagem: 'O WMS recusou o cancelamento (documento já em conferência ou adiante).', responsavel: 'supervisor', transitorio: false },
  { codigo: 'CONFIGURACAO_WMS_INCOMPLETA', mensagem: 'Falta configuração no WMS (ex.: endereço de cancelamento).', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'ERRO_VALIDACAO_GATEWAY', mensagem: 'O LogiTrack recusou o registro.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'REQUISICAO_RECUSADA', mensagem: 'O LogiTrack recusou a requisição inteira (erro do conector).', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'RETENTATIVAS_ESGOTADAS', mensagem: 'Falhou por mais de 24 h com o LogiTrack no ar; parado para análise.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'DOCUMENTO_CANCELADO_NO_WMS', mensagem: 'O WMS respondeu que o documento já existe, mas lá ele está cancelado; nada novo foi gravado.', responsavel: 'supervisor', transitorio: false },
  { codigo: 'DOCUMENTO_DUPLICADO', mensagem: 'Já existe no WMS outro documento ativo com o mesmo código ou o mesmo número de pedido para o cliente.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'DOCUMENTO_EXCLUIDO', mensagem: 'O documento foi excluído no WMS e não pode ser reenviado.', responsavel: 'supervisor', transitorio: false },
  { codigo: 'NOTA_RECUSADA', mensagem: 'O WMS recusou a nota fiscal de saída.', responsavel: 'cadastro_cliente', transitorio: false },
  { codigo: 'PEDIDO_DA_NOTA_AUSENTE', mensagem: 'O pedido desta nota não está no WMS.', responsavel: 'supervisor', transitorio: false },
  { codigo: 'SELO_DIFERENTE', mensagem: 'Os itens que o WMS recebeu não conferem com os enviados, duas vezes. Nada foi gravado.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'DOCUMENTO_GRANDE_DEMAIS', mensagem: 'O LogiTrack recusou o documento por ser grande demais, duas vezes. O documento inteiro não foi gravado.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'CONTEUDO_ILEGIVEL', mensagem: 'O conteúdo guardado na fila deste computador não pôde ser lido. O registro volta sozinho na próxima leitura do Winthor.', responsavel: 'suporte_logitrack', transitorio: false },
  { codigo: 'VALIDACAO_LOCAL', mensagem: 'Registro bloqueado pelo conector antes do envio (dado inválido).', responsavel: 'cadastro_cliente', transitorio: false },
];

export const ERROS: ReadonlyMap<string, DefinicaoErro> = new Map(lista.map((e) => [e.codigo, e]));

export function descreverErro(codigo: string): DefinicaoErro {
  return ERROS.get(codigo) ?? {
    codigo,
    mensagem: 'Erro não catalogado.',
    responsavel: 'suporte_logitrack',
    transitorio: false,
  };
}

/**
 * Traduz o texto de erro de um item recusado pelo gateway para um código do catálogo.
 * O gateway não devolve código por item no lote, só a mensagem; por isso a classificação
 * é por padrão de texto. Erros que parecem de banco/infra viram transitórios.
 */
export function classificarErroItem(status: string, texto: string | undefined, codigoGateway?: string): string {
  const t = (texto ?? '').toLowerCase();
  if (status === 'id_alteracao_conflict') return 'ID_ALTERACAO_CONFLITO';
  // Documentos (gravação atômica, v13+): o item do lote traz o código do erro.
  switch ((codigoGateway ?? '').toUpperCase()) {
    case 'ITEMS_INVALID': return /produto_inativo/.test(t) ? 'PRODUTO_INATIVO' : 'ITENS_INVALIDOS';
    case 'SELO_DIFERENTE': case 'SELO_INVALIDO': return 'SELO_DIFERENTE';
    case 'DOCUMENTO_SEM_ITENS': return 'CAMPOS_OBRIGATORIOS';
    case 'DOCUMENTO_DUPLICADO': return 'DOCUMENTO_DUPLICADO';
    case 'DOCUMENTO_EXCLUIDO': return 'DOCUMENTO_EXCLUIDO';
    case 'REFERENCIA_INVALIDA': return 'REFERENCIA_NAO_ENCONTRADA';
    case 'INTERNAL_ERROR': return 'ERRO_TEMPORARIO_BANCO';
  }
  if (/documento_excluido/.test(t)) return 'DOCUMENTO_EXCLUIDO';
  if (/deadlock|could not serialize|timeout|tempo esgotado|connection|conex[aã]o|temporar|too many|\block\b|statement timeout|canceling statement/.test(t)) {
    return 'ERRO_TEMPORARIO_BANCO';
  }
  if (/items_invalid|itens? inv[aá]lid|item\(ns\) com erro/.test(t)) return 'ITENS_INVALIDOS';
  if (/produto_inativo|produto inativo/.test(t)) return 'PRODUTO_INATIVO';
  if (/n[aã]o encontrad|not found|reference_not_found/.test(t)) return 'REFERENCIA_NAO_ENCONTRADA';
  if (/campos ausentes|obrigat[oó]ri|array itens/.test(t)) return 'CAMPOS_OBRIGATORIOS';
  return 'ERRO_VALIDACAO_GATEWAY';
}

/** Falhas em que o problema pode ser o LogiTrack (ou a internet) fora do ar, e não o item. */
export const FALHAS_DE_DISPONIBILIDADE: ReadonlySet<string> = new Set([
  'REDE_INDISPONIVEL', 'TEMPO_ESGOTADO', 'GATEWAY_INDISPONIVEL', 'LIMITE_DE_TAXA', 'RESPOSTA_INVALIDA',
]);
