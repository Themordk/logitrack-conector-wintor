/**
 * O que dizer para quem está olhando uma pendência: o nome do problema, quem resolve, o que
 * fazer e o que o botão da tela pode fazer. Um lugar só, para o painel e a tela Pendências.
 */
import { descreverErro, type Responsavel } from '../motor/erros.js';

/**
 * tentar: o botão "Tentar de novo" ajuda.
 * resolver: só uma pessoa sabe se está certo; o botão registra quem conferiu.
 * null: o conector resolve sozinho quando a origem for corrigida.
 */
export type Acao = 'tentar' | 'resolver' | null;

export interface Orientacao {
  titulo: string;
  quem: Responsavel;
  fazer: string;
  acao: Acao;
}

const SOZINHO = 'Depois de corrigido, o conector lê de novo e envia sozinho.';

const LISTA: Record<string, Orientacao> = {
  // Retidos antes de ir ao WMS
  LEITURA_INCOMPLETA: { titulo: 'Documento lido pela metade', quem: 'cadastro_cliente', fazer: 'Confira se o pedido ou a nota ainda está sendo digitado no Winthor. O conector lê de novo sozinho.', acao: 'tentar' },
  DOCUMENTO_INCOMPLETO: { titulo: 'Falta informação no documento', quem: 'cadastro_cliente', fazer: `Complete no Winthor o que o motivo aponta. ${SOZINHO}`, acao: 'tentar' },
  DOCUMENTO_SEM_ITENS: { titulo: 'Documento sem itens', quem: 'cadastro_cliente', fazer: `Confira os itens no Winthor. ${SOZINHO}`, acao: 'tentar' },
  ITEM_QUANTIDADE_INVALIDA: { titulo: 'Item com quantidade inválida', quem: 'cadastro_cliente', fazer: `Corrija a quantidade no Winthor. ${SOZINHO}`, acao: 'tentar' },
  NF_OPERACOES_MISTURADAS: { titulo: 'Nota com tipos de operação diferentes', quem: 'cadastro_cliente', fazer: 'Confira o tipo de operação dos itens da nota no Winthor.', acao: 'tentar' },
  // Diferenças entre os dois sistemas
  DOCUMENTO_ALTERADO_APOS_ENVIO: { titulo: 'Alterado no Winthor depois de ir ao WMS', quem: 'supervisor', fazer: 'Se a conferência já começou, estorne no WMS para o conector trocar a versão, ou acerte a diferença à mão.', acao: 'tentar' },
  PEDIDO_NAO_MARCADO: { titulo: 'Pedido não marcado no Winthor', quem: 'supervisor', fazer: 'Compare o pedido no Winthor e no WMS. Se estiverem iguais, tente de novo.', acao: 'tentar' },
  DOCUMENTO_DIVERGENTE_NO_WMS: { titulo: 'Diferente no WMS', quem: 'supervisor', fazer: 'Compare os itens no Winthor e no WMS. Se estiverem iguais, tente de novo.', acao: 'tentar' },
  DOCUMENTO_ACEITO_PARCIAL: { titulo: 'O WMS gravou só parte dos itens', quem: 'supervisor', fazer: 'Complete o documento no WMS e marque como resolvido.', acao: 'resolver' },
  PEDIDO_FATURADO_FORA_DO_WMS: { titulo: 'Faturado sem a versão nova no WMS', quem: 'supervisor', fazer: 'Confira a separação e a expedição deste pedido e marque como resolvido.', acao: 'resolver' },
  POS_PROCESSAMENTO_ATRASADO: { titulo: 'Conferência atrasada', quem: 'ti_cliente', fazer: 'Confira se o banco do Winthor e a internet estão respondendo. O conector continua tentando.', acao: 'tentar' },
  // Nota fiscal de saída
  NOTA_CANCELADA_PEDIDO_ABERTO: { titulo: 'Nota cancelada e pedido ainda aberto', quem: 'supervisor', fazer: 'Segure a expedição deste pedido. Se ele for faturado de novo ou cancelado no Winthor, o conector avisa o WMS sozinho.', acao: null },
  PEDIDO_NAO_CANCELADO_COM_A_NOTA: { titulo: 'Nota cancelada e pedido ainda ativo no WMS', quem: 'supervisor', fazer: 'Decida no WMS o que fazer com a separação ou a carga, cancele o pedido lá e marque como resolvido.', acao: 'resolver' },
  NOTA_INCOMPLETA: { titulo: 'Nota de saída incompleta', quem: 'cadastro_cliente', fazer: `Confira a nota no Winthor. ${SOZINHO}`, acao: 'tentar' },
  NOTA_RECUSADA: { titulo: 'O WMS recusou a nota de saída', quem: 'cadastro_cliente', fazer: 'Corrija o que o motivo aponta e tente de novo.', acao: 'tentar' },
  PEDIDO_DA_NOTA_AUSENTE: { titulo: 'O pedido da nota não está no WMS', quem: 'supervisor', fazer: 'Confira no WMS se o pedido foi excluído. Se ele voltar, tente de novo.', acao: 'tentar' },
  // Recusados pelo WMS
  DEPENDENCIA_AUSENTE: { titulo: 'Esperando um cadastro', quem: 'cadastro_cliente', fazer: `Corrija no Winthor o cadastro que o motivo aponta. ${SOZINHO}`, acao: 'tentar' },
  REFERENCIA_NAO_ENCONTRADA: { titulo: 'Cadastro não encontrado no WMS', quem: 'cadastro_cliente', fazer: 'Confira se o cliente, o produto, o tipo ou a rota já está no WMS e tente de novo.', acao: 'tentar' },
  CAMPOS_OBRIGATORIOS: { titulo: 'Cadastro incompleto', quem: 'cadastro_cliente', fazer: `Complete no Winthor os campos que faltam. ${SOZINHO}`, acao: 'tentar' },
  ITENS_INVALIDOS: { titulo: 'Item recusado pelo WMS', quem: 'cadastro_cliente', fazer: 'Corrija o produto que o motivo aponta e tente de novo. Nada foi gravado.', acao: 'tentar' },
  PRODUTO_INATIVO: { titulo: 'Produto inativo no WMS', quem: 'cadastro_cliente', fazer: 'Reative o produto ou retire do documento, e tente de novo.', acao: 'tentar' },
  CANCELAMENTO_RECUSADO: { titulo: 'O WMS não deixou cancelar', quem: 'supervisor', fazer: 'Estorne a conferência no WMS e tente de novo, ou trate como devolução.', acao: 'tentar' },
  DOCUMENTO_CANCELADO_NO_WMS: { titulo: 'Cancelado no WMS', quem: 'supervisor', fazer: 'O pedido foi cancelado no WMS. Para receber de novo, a conexão precisa permitir o reenvio de cancelado.', acao: 'tentar' },
  DOCUMENTO_EXCLUIDO: { titulo: 'Excluído no WMS', quem: 'supervisor', fazer: 'O documento foi excluído no WMS e não volta por aqui. Lance à mão no WMS, se for preciso.', acao: null },
  DOCUMENTO_DUPLICADO: { titulo: 'Já existe outro igual no WMS', quem: 'suporte_logitrack', fazer: 'Há outro documento ativo com o mesmo número para este parceiro. Cancele o que estiver errado e tente de novo.', acao: 'tentar' },
  CONFIGURACAO_WMS_INCOMPLETA: { titulo: 'Falta configurar o WMS', quem: 'suporte_logitrack', fazer: 'Complete no WMS o que o motivo aponta e tente de novo.', acao: 'tentar' },
  RETENTATIVAS_ESGOTADAS: { titulo: 'Falhou por mais de 24 horas', quem: 'suporte_logitrack', fazer: 'Gere o pacote de suporte no Painel e mande ao suporte. Pode tentar de novo.', acao: 'tentar' },
};

/** Diferenças da conciliação. O conector só aponta: nenhuma tem botão. */
const DIFERENCAS: Record<string, Omit<Orientacao, 'acao'>> = {
  FALTA_NO_WMS: { titulo: 'Está no Winthor e falta no WMS', quem: 'supervisor', fazer: 'Se a mercadoria já saiu ou entrou, acerte o estoque no WMS. Se não, chame o suporte LogiTrack para enviar o documento de novo.' },
  CANCELADO_NO_WMS: { titulo: 'Cancelado no WMS e valendo no Winthor', quem: 'supervisor', fazer: 'Veja no WMS quem cancelou e por quê. Se está certo, cancele também no Winthor. Se foi engano, chame o suporte LogiTrack.' },
  SO_NO_WMS: { titulo: 'Só vale no WMS', quem: 'supervisor', fazer: 'Cancele o documento no WMS. Se a separação ou a conferência já começou, estorne antes.' },
  ITENS_DIFERENTES: { titulo: 'Itens diferentes', quem: 'supervisor', fazer: 'Compare o documento nos dois sistemas e acerte o que estiver errado.' },
  ESTOQUE_DIFERENTE: { titulo: 'Estoque diferente', quem: 'supervisor', fazer: 'Conte o produto no depósito e acerte o sistema que estiver errado.' },
};
export const orientarDiferenca = (codigo: string): Omit<Orientacao, 'acao'> => DIFERENCAS[codigo] ?? { titulo: codigo, quem: 'suporte_logitrack', fazer: 'Fale com o suporte LogiTrack.' };

export function orientar(codigo: string): Orientacao {
  const o = LISTA[codigo];
  if (o) return o;
  const e = descreverErro(codigo);
  return { titulo: e.mensagem.replace(/[.;(].*$/s, ''), quem: e.responsavel, fazer: 'Gere o pacote de suporte no Painel e mande ao suporte. Pode tentar de novo.', acao: 'tentar' };
}

const NOMES: Record<string, string> = {
  PED: 'pedido', REQ: 'requisição', NFE: 'nota da transação', NFS: 'nota de saída da transação', PROD: 'produto', CLI: 'cliente', FORN: 'fornecedor', ROTA: 'rota', GRP: 'grupo', TS: 'tipo de saída', TE: 'tipo de entrada',
};

/** Tira do texto os códigos internos: quem lê a tela conhece "produto 880", e não "WTH-PROD-880". */
export function emPalavras(texto: string): string {
  const t = texto
    .replace(/\bDocumento WTH-(?:PED|REQ|NFE)-\S+ (?=recusado)/g, 'Documento ')
    .replace(/\s*\|\s*/g, ' ')
    // "WTH-PROD-880: PRODUTO_INATIVO Produto 'WTH-PROD-880' está inativo": fica só a frase.
    .replace(/WTH-[A-Z]+-[\w.-]+: [A-Z]+(?:_[A-Z]+)+ (?=\S)/g, '')
    .replace(/\b[A-Z]+(?:_[A-Z]+)+: /g, '')
    .replace(/\b(Produto|Parceiro|Pedido|Requisição|Rota) '?WTH-[A-Z]+-([\w.-]*\w)'?/g, '$1 $2')
    .replace(/'?WTH-([A-Z]+)-([\w.-]*\w)'?/g, (tudo, tipo: string, n: string) => (NOMES[tipo] ? `${NOMES[tipo]} ${n}` : tudo))
    .replace(/item\(ns\)/g, 'itens')
    .replace(/\.;/g, '.')
    .trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}
