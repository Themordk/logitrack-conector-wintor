/**
 * Trava de processo: impede dois processos enviando a mesma fila ao mesmo tempo
 * (ex.: rodar "enviar-pendentes" com o serviço já ativo).
 * Se o arquivo de trava existir mas o processo dono não estiver mais vivo (queda),
 * a trava é assumida.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export class ErroTrava extends Error {
  constructor(public readonly pid: number) {
    super(`Outro processo do conector (PID ${pid}) já está usando esta fila. Pare o serviço antes de rodar este comando.`);
    this.name = 'ErroTrava';
  }
}

function processoVivo(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function adquirirTrava(arquivoFila: string): () => void {
  const caminho = `${arquivoFila}.trava`;
  mkdirSync(dirname(caminho), { recursive: true });
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const fd = openSync(caminho, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      let liberada = false;
      return () => {
        if (liberada) return;
        liberada = true;
        try {
          if (readFileSync(caminho, 'utf8').trim() === String(process.pid)) unlinkSync(caminho);
        } catch {
          // já removida
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(caminho, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processoVivo(pid)) throw new ErroTrava(pid);
      unlinkSync(caminho); // trava órfã de uma queda: assume
    }
  }
  throw new Error(`Não foi possível obter a trava ${caminho}.`);
}
