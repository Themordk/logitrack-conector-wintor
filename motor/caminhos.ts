/**
 * Onde ficam as coisas.
 *
 *   Programa (Arquivos de Programas)   só leitura, trocado a cada atualização
 *   Dados (ProgramData)                config\ dados\ copias\ logs\ — a atualização não toca
 */
import { dirname, join, resolve } from 'node:path';

/** true quando roda como programa único (.exe). */
export const EMPACOTADO = Boolean((process as unknown as { pkg?: unknown }).pkg);

export function pastaPrograma(): string {
  return EMPACOTADO ? dirname(process.execPath) : process.cwd();
}

export function pastaDados(): string {
  const forcada = process.env.LT_CONECTOR_DIR?.trim();
  if (forcada) return resolve(forcada);
  if (process.platform === 'win32') {
    return join(process.env.ProgramData ?? process.env.PROGRAMDATA ?? 'C:\\ProgramData', 'CORE LogiTrack', 'Conector Winthor');
  }
  return EMPACOTADO ? '/var/lib/core-logitrack-conector' : process.cwd();
}

export const caminhoConfig = (base = pastaDados()): string => join(base, 'config', 'conector.json');
/** Lido por qualquer usuário deste computador: ver a situação e rodar uma leitura agora. */
export const caminhoToken = (base = pastaDados()): string => join(base, 'api-token');
/** Só administradores: pausar, reprocessar e reiniciar. */
export const caminhoTokenAdmin = (base = pastaDados()): string => join(base, 'api-token-admin');
