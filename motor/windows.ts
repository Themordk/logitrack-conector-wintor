/** Nomes e identidades usados no Windows. */
import { createHash } from 'node:crypto';

export const NOME_SERVICO = 'LogiTrackConectorWinthor';
export const TITULO_SERVICO = 'CORE LogiTrack - Conector Winthor';
/** Conta própria do serviço, criada pelo Windows, sem senha e sem poderes de administrador. */
export const CONTA_SERVICO = `NT SERVICE\\${NOME_SERVICO}`;

/**
 * Identidade (SID) da conta do serviço, que o Windows calcula a partir do nome. Só dá para usá-la
 * em permissões depois que o serviço existe: antes, o Windows responde que não a conhece.
 */
export function sidDoServico(nome: string): string {
  const h = createHash('sha1').update(Buffer.from(nome.toUpperCase(), 'utf16le')).digest();
  return `S-1-5-80-${[0, 4, 8, 12, 16].map((i) => h.readUInt32LE(i)).join('-')}`;
}
