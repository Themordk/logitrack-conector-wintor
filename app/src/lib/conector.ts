/** Ponte com o Rust. Fora do aplicativo (navegador, desenvolvimento), usa dados inventados. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { RespostaAcao, RespostaPendencias, StatusGeral } from './tipos';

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
  rodarRotina: (rotina: string) => chamar<RespostaAcao>('rodar_rotina', { rotina }),
  iniciarServico: () => chamar<RespostaAcao>('iniciar_servico'),
  abrirLogs: () => chamar<void>('abrir_pasta_logs'),
  exportarDiagnostico: () => chamar<RespostaAcao & { arquivo?: string }>('exportar_diagnostico'),
};

/** Pedidos do menu da bandeja (por enquanto, só "painel"). */
export async function aoReceberPedido(fn: (pedido: string) => void): Promise<() => void> {
  if (!noAplicativo) return () => undefined;
  return listen<string>('pedido', (e) => fn(e.payload));
}
