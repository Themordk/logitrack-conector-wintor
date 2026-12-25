/**
 * Trava de processo: impede dois processos usando a mesma fila ao mesmo tempo
 * (ex.: rodar "enviar-pendentes" com o serviço ligado).
 *
 * Quem segura a trava é o sistema operacional (bloqueio de arquivo, mantido por uma transação
 * exclusiva do SQLite num arquivo vazio ao lado da fila). Se o processo cair ou a energia
 * acabar, o Windows solta o bloqueio na hora. O número do processo é gravado só para a mensagem:
 * a versão 0.4 confiava nele, e o Windows pode dar o mesmo número a outro programa depois de
 * uma queda, o que impedia o conector de subir.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class ErroTrava extends Error {
  constructor(public readonly pid: number | null) {
    super(`Outro processo do conector${pid ? ` (PID ${pid})` : ''} já está usando esta fila. Pare o serviço antes de rodar este comando.`);
    this.name = 'ErroTrava';
  }
}

export function adquirirTrava(arquivoFila: string): () => void {
  const caminho = `${arquivoFila}.bloqueio`;
  const arquivoPid = `${arquivoFila}.pid`;
  mkdirSync(dirname(caminho), { recursive: true });
  const db = new DatabaseSync(caminho);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN EXCLUSIVE');
  } catch (e) {
    db.close();
    if (!/locked|busy/i.test((e as Error).message)) throw e;
    let pid: number | null = null;
    try {
      pid = Number(readFileSync(arquivoPid, 'utf8').trim()) || null;
    } catch {
      // só informativo
    }
    throw new ErroTrava(pid);
  }
  try {
    writeFileSync(arquivoPid, String(process.pid));
  } catch {
    // só informativo
  }
  let liberada = false;
  return () => {
    if (liberada) return;
    liberada = true;
    rmSync(arquivoPid, { force: true });
    try {
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  };
}
