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
  fila?: { aguardando: number; emQuarentena: number; pendencias: number; conferenciasPendentes: number; notasEmObservacao: number; maisAntigaMs: number | null };
  hoje?: { enviados: number; conferidos: number; documentos: number; documentosConferidos: number; ultimoEnvioEm: number | null };
  rotinas?: Rotina[];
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

export interface Pendencia {
  entidade: string;
  chave: string;
  codigo: string;
  mensagem: string;
  criado_em: number;
}

export interface Recusado {
  id: number;
  entidade: string;
  chave: string;
  erro_codigo: string | null;
  erro_mensagem: string | null;
  responsavel: string;
  atualizado_em: number;
}

export interface RespostaAcao {
  ok: boolean;
  codigo?: string;
  mensagem?: string;
  [extra: string]: unknown;
}

export interface RespostaPendencias extends RespostaAcao {
  pendencias?: Pendencia[];
  quarentena?: Recusado[];
}
