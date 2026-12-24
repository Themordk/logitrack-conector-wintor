/**
 * Conteúdo dos documentos cifrado na fila em disco (nome, CNPJ, preço, itens).
 *
 * AES-256-GCM com uma chave própria da fila, guardada no cofre (config/fila.chave.dat), que só
 * abre neste computador. Copiar o arquivo da fila para outra máquina não revela nada.
 * Texto sem o prefixo "c1:" é conteúdo antigo (0.4.x), aceito na leitura e cifrado na abertura.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const PREFIXO_CIFRA = 'c1:';

export interface Cifra {
  cifrar(texto: string): string;
  abrir(texto: string): string;
}

export function criarCifra(chave: Buffer): Cifra {
  if (chave.length !== 32) throw new Error('A chave da fila deve ter 32 bytes.');
  return {
    cifrar(texto) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', chave, iv);
      const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
      return PREFIXO_CIFRA + Buffer.concat([iv, c.getAuthTag(), dados]).toString('base64');
    },
    abrir(texto) {
      if (!texto.startsWith(PREFIXO_CIFRA)) return texto;
      const b = Buffer.from(texto.slice(PREFIXO_CIFRA.length), 'base64');
      const d = createDecipheriv('aes-256-gcm', chave, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    },
  };
}

/** Sem cifra (testes e fila em memória). Recusa conteúdo cifrado em vez de devolver lixo. */
export const SEM_CIFRA: Cifra = {
  cifrar: (t) => t,
  abrir(t) {
    if (t.startsWith(PREFIXO_CIFRA)) throw new Error('Conteúdo cifrado: falta a chave da fila.');
    return t;
  },
};
