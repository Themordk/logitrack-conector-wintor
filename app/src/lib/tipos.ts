/** Formatos devolvidos pelo serviço (interface local) e pelo aplicativo. */

export type SituacaoServico = 'rodando' | 'parado' | 'iniciando' | 'parando' | 'nao_instalado' | 'desconhecido';

/** Resumo calculado no Rust (src-tauri/src/estado.rs): a janela e a bandeja usam a mesma regra. */
export interface Indicador {
  nivel: 'ok' | 'atencao' | 'erro';
  titulo: string;
  detalhe: string;
}

export interface Rotina {
  nome: string;
  titulo: string;
  intervaloMs: number;
  /** HH:MM: roda uma vez por dia, e não a cada intervalo. */
  horario: string | null;
  pausada: boolean;
  rodando: boolean;
  ultimaEm: number | null;
  ultimaDuracaoMs: number | null;
  ultimaOkEm: number | null;
  erro: string | null;
}

export interface StatusConector {
  versao: string;
  fase: 'aguardando_configuracao' | 'iniciando' | 'rodando' | 'erro';
  mensagem: string;
  computador: string;
  ambiente: 'homologacao' | 'producao' | null;
  modo: 'normal' | 'simulacao' | null;
  configuracao: string;
  /** Só com fase "rodando". */
  filial?: string;
  movimentosAtivos?: boolean;
  oracle?: { conectado: boolean; versao: string | null; erro: string | null; desde: number };
  wms?: { conectado: boolean; chaveRecusada: boolean; pausadoPorFalha: boolean };
  /** Ligação deste computador com o WMS (motor/vinculo.ts). */
  vinculo?: { situacao: 'desligado' | 'registrando' | 'ativo' | 'sem_suporte' | 'recusado'; codigo: string | null; mensagem: string | null; outroComputador: string | null; desde: number; ultimoSinalEm: number | null; versaoNova: string | null };
  fila?: { aguardando: number; emQuarentena: number; pendencias: number; conferenciasPendentes: number; notasEmObservacao: number; maisAntigaMs: number | null };
  hoje?: { enviados: number; conferidos: number; documentos: number; documentosConferidos: number; ultimoEnvioEm: number | null };
  rotinas?: Rotina[];
  /** Diferenças da última conciliação. */
  diferencas?: number;
  ultimaCopiaEm?: number | null;
  fuso?: { fuso: string; sistema: string; igual: boolean };
}

export interface StatusGeral {
  indicador: Indicador;
  servico: SituacaoServico;
  /** null quando a interface local não responde (serviço parado ou iniciando). */
  conector: StatusConector | null;
  erro: string | null;
  versaoApp: string;
  computador: string;
}

export type Tom = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export interface ItemPendente {
  entidade: string;
  chave: string;
  numero: string | null;
  codigo: string;
  motivo: string;
  desde: number;
}

/** Pendências com o mesmo motivo (winthor/orientacoes.ts diz quem resolve e o que fazer). */
export interface GrupoPendencias {
  codigo: string;
  tipo: 'documento' | 'cadastro';
  titulo: string;
  quem: string;
  fazer: string;
  acao: 'tentar' | 'resolver' | null;
  total: number;
  itens: ItemPendente[];
}

export type GrupoSituacao = 'atencao' | 'andamento' | 'conferido' | 'cancelado';

export interface Documento {
  entidade: string;
  chave: string;
  numero: string | null;
  parceiro: string | null;
  itens: number | null;
  situacao: { grupo: GrupoSituacao; rotulo: string; tom: Tom };
  atualizadoEm: number;
}

export interface DetalheDocumento extends Documento {
  eventos: { em: number; titulo: string; detalhe?: string; tom: Tom }[];
  itensDetalhe: { produto: string; linha: string | null; quantidade: number }[];
}

export interface RespostaAcao {
  ok: boolean;
  codigo?: string;
  mensagem?: string;
  [extra: string]: unknown;
}

export interface RespostaPendencias extends RespostaAcao {
  grupos?: GrupoPendencias[];
  total?: number;
}

export interface RespostaDocumentos extends RespostaAcao {
  documentos?: Documento[];
  total?: number;
  cortado?: boolean;
}

export interface ItemDiagnostico { grupo: string; item: string; situacao: 'OK' | 'AVISO' | 'FALHA'; detalhe: string; ms?: number }
export interface RespostaDiagnostico extends RespostaAcao { itens?: ItemDiagnostico[] }
export interface RespostaAcoes extends RespostaAcao { acoes?: { em: number; usuario: string; titulo: string; detalhes: string[] }[] }

export interface ResumoConciliacao { em: number; desde: number | null; conferidos: number; aCaminho: number; diferencas: number }

export interface GrupoConciliacao {
  codigo: string;
  titulo: string;
  quem: string;
  fazer: string;
  total: number;
  itens: { entidade: string; chave: string; numero: string | null; detalhe: string; noErp: number | null; noWms: number | null; desde: number; conhecido: boolean }[];
}

export interface RespostaConciliacao extends RespostaAcao {
  simulacao?: boolean;
  ligada?: boolean;
  tipos?: ('documentos' | 'estoque')[];
  horario?: string;
  documentos?: ResumoConciliacao | null;
  estoque?: ResumoConciliacao | null;
  grupos?: GrupoConciliacao[];
}

export interface RespostaDetalhe extends RespostaAcao {
  documento?: DetalheDocumento;
  pendencias?: GrupoPendencias[];
}
