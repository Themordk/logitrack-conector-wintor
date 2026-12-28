/** Ponte com o Rust. Fora do aplicativo (navegador, desenvolvimento), usa dados inventados. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DadosConfiguracao, RespostaConfiguracao, RespostaTeste, ResultadoOracle, ResultadoViews, ResultadoWms } from './configuracao';
import type { GrupoSituacao, RespostaAcao, RespostaAcoes, RespostaConciliacao, RespostaDetalhe, RespostaDiagnostico, RespostaDocumentos, RespostaPendencias, StatusGeral } from './tipos';

export interface FiltroDocumentos { busca: string; tipo: string; grupo: GrupoSituacao | ''; limite: number }

const noAplicativo = '__TAURI_INTERNALS__' in window;

async function chamar<T>(comando: string, args?: Record<string, unknown>): Promise<T> {
  if (noAplicativo) return invoke<T>(comando, args);
  if (!import.meta.env.DEV) throw new Error('Abra pelo aplicativo instalado.');
  const { simular } = await import('./simulado');
  return simular(comando, args) as T;
}

export const conector = {
  status: () => chamar<StatusGeral>('obter_status'),
  pendencias: () => chamar<RespostaPendencias>('obter_pendencias'),
  documentos: (f: FiltroDocumentos) => chamar<RespostaDocumentos>('listar_documentos', { ...f }),
  documento: (entidade: string, chave: string) => chamar<RespostaDetalhe>('detalhar_documento', { entidade, chave }),
  tentarDeNovo: (alvo: { entidade: string; chave: string } | { codigo: string; tipo: string }) => chamar<RespostaAcao>('tentar_de_novo', { alvo }),
  resolverPendencia: (alvo: { entidade: string; chave: string; codigo: string; motivo: string }) => chamar<RespostaAcao>('resolver_pendencia', { alvo }),
  conciliacao: () => chamar<RespostaConciliacao>('obter_conciliacao'),
  salvarPlanilhaConciliacao: () => chamar<RespostaAcao & { arquivo?: string }>('salvar_planilha_conciliacao'),
  rodarRotina: (rotina: string) => chamar<RespostaAcao>('rodar_rotina', { rotina }),
  iniciarServico: () => chamar<RespostaAcao>('iniciar_servico'),
  abrirLogs: () => chamar<void>('abrir_pasta_logs'),
  lerConfiguracao: () => chamar<RespostaConfiguracao>('ler_configuracao'),
  testarOracle: (oracle: DadosConfiguracao['oracle']) => chamar<RespostaTeste<ResultadoOracle>>('testar_configuracao', { rotina: 'testar-oracle', corpo: { oracle } }),
  conferirViews: (oracle: DadosConfiguracao['oracle']) => chamar<RespostaTeste<ResultadoViews>>('testar_configuracao', { rotina: 'conferir-views', corpo: { oracle } }),
  testarWms: (wms: DadosConfiguracao['wms']) => chamar<RespostaTeste<ResultadoWms>>('testar_configuracao', { rotina: 'testar-wms', corpo: { wms } }),
  liberarInstantClient: (pasta: string) => chamar<RespostaAcao>('liberar_instant_client', { pasta }),
  salvarConfiguracao: (dados: DadosConfiguracao) => chamar<RespostaAcao>('salvar_configuracao', { dados }),
  salvarMaterialTi: (relatorio: string | null, esquema: string, filial: string) => chamar<RespostaAcao>('salvar_material_ti', { relatorio, esquema, filial }),
  diagnosticar: () => chamar<RespostaDiagnostico>('fazer_diagnostico'),
  acoes: () => chamar<RespostaAcoes>('listar_acoes'),
  exportarDiagnostico: () => chamar<RespostaAcao & { arquivo?: string }>('exportar_diagnostico'),
};

/** Pedidos do menu da bandeja (por enquanto, só "painel"). */
export async function aoReceberPedido(fn: (pedido: string) => void): Promise<() => void> {
  if (!noAplicativo) return () => undefined;
  return listen<string>('pedido', (e) => fn(e.payload));
}
