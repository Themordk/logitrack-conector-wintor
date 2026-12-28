/**
 * Importa a instalação manual da 0.4 (pasta com config\, dados\ e o programa em Node): copia
 * a configuração, os segredos e a fila, e desativa a antiga para as duas nunca rodarem juntas.
 *
 * Nada é apagado: o conector.json antigo só ganha outro nome.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gravarSegredos, lerSegredos, type OpcoesCofre } from '../motor/cofre.js';
import { carregarConfig } from '../motor/config.js';

const PACOTE_ANTIGO = 'conector-logitrack-winthor';

export function ehInstalacaoAntiga(pasta: string): boolean {
  try {
    const p = JSON.parse(readFileSync(join(pasta, 'package.json'), 'utf8')) as { name?: string };
    return p.name === PACOTE_ANTIGO && existsSync(join(pasta, 'config', 'conector.json'));
  } catch {
    return false;
  }
}

/** Procura a instalação antiga nos lugares prováveis (raiz do disco e pastas LogiTrack). */
export function procurarInstalacaoAntiga(raizes = process.platform === 'win32' ? ['C:\\', 'D:\\'] : []): string[] {
  const achadas = new Set<string>();
  const olhar = (pasta: string, nivel: number) => {
    let nomes: string[];
    try {
      nomes = readdirSync(pasta, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return;
    }
    for (const n of nomes) {
      if (!/conector|logi-?track/i.test(n)) continue;
      const p = join(pasta, n);
      if (ehInstalacaoAntiga(p)) achadas.add(p);
      else if (nivel < 3) olhar(p, nivel + 1);
    }
  };
  for (const r of raizes) olhar(r, 1);
  return [...achadas];
}

/** O conector antigo está aberto agora? (o número do processo pode ter ido para outro programa) */
function antigoRodando(arquivoFila: string): number | null {
  try {
    const pid = Number(readFileSync(`${arquivoFila}.trava`, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    if (process.platform !== 'win32') return pid;
    const saida = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    return /node/i.test(saida) ? pid : null;
  } catch {
    return null;
  }
}

export interface ResultadoImportacao {
  importado: boolean;
  codigo: 'IMPORTADO' | 'JA_CONFIGURADO' | 'NADA_ENCONTRADO' | 'VARIAS_ENCONTRADAS' | 'ANTIGO_RODANDO';
  mensagem: string;
  origem?: string;
  registrosNaFila?: number;
}

export function importarInstalacaoAntiga(op: { origem?: string; destino: string; raizes?: string[]; cofre?: OpcoesCofre }): ResultadoImportacao {
  const configNova = join(op.destino, 'config', 'conector.json');
  if (existsSync(configNova)) return { importado: false, codigo: 'JA_CONFIGURADO', mensagem: 'Este computador já tem a configuração do conector; nada foi importado.' };

  let origem = op.origem ? resolve(op.origem) : undefined;
  if (origem && !ehInstalacaoAntiga(origem)) return { importado: false, codigo: 'NADA_ENCONTRADO', mensagem: `Não há uma instalação do conector 0.4 em ${origem}.` };
  if (!origem) {
    const achadas = procurarInstalacaoAntiga(op.raizes);
    if (!achadas.length) return { importado: false, codigo: 'NADA_ENCONTRADO', mensagem: 'Nenhuma instalação antiga encontrada.' };
    if (achadas.length > 1) return { importado: false, codigo: 'VARIAS_ENCONTRADAS', mensagem: `Mais de uma instalação antiga: ${achadas.join('; ')}. Escolha uma com --pasta.` };
    origem = achadas[0]!;
  }

  const caminhoAntigo = join(origem, 'config', 'conector.json');
  const antiga = carregarConfig(caminhoAntigo);
  const pid = antigoRodando(antiga.fila.arquivo);
  if (pid) return { importado: false, codigo: 'ANTIGO_RODANDO', origem, mensagem: `O conector antigo está aberto (PID ${pid}). Feche-o e instale de novo.` };

  // Só o que muda de lugar é reescrito; o resto da configuração vai como está.
  const bruta = JSON.parse(readFileSync(caminhoAntigo, 'utf8').replace(/^\uFEFF/, '')) as Record<string, any>;
  if (bruta.fila) delete bruta.fila.arquivo;
  if (bruta.log) delete bruta.log.pasta;
  delete bruta.segredos;
  delete bruta.simulacao;
  if (typeof bruta.oracle?.libDir === 'string' && bruta.oracle.libDir && !isAbsolute(bruta.oracle.libDir)) bruta.oracle.libDir = resolve(origem, bruta.oracle.libDir);

  mkdirSync(join(op.destino, 'config'), { recursive: true });
  const provisoria = `${configNova}.importando`;
  let registros = 0;
  try {
    writeFileSync(provisoria, JSON.stringify(bruta, null, 2) + '\n', 'utf8');
    const nova = carregarConfig(provisoria);
    if (existsSync(antiga.segredos.arquivo)) gravarSegredos(nova.segredos.arquivo, lerSegredos(antiga.segredos.arquivo, op.cofre), op.cofre);
    if (existsSync(antiga.fila.arquivo)) {
      mkdirSync(dirname(nova.fila.arquivo), { recursive: true });
      rmSync(nova.fila.arquivo, { force: true });
      const db = new DatabaseSync(antiga.fila.arquivo);
      try {
        db.exec(`VACUUM INTO '${nova.fila.arquivo.replace(/'/g, "''")}'`);
        registros = Number((db.prepare('SELECT COUNT(*) AS n FROM registro').get() as { n: number }).n);
      } finally {
        db.close();
      }
    }
    renameSync(caminhoAntigo, `${caminhoAntigo}.importado`);
    renameSync(provisoria, configNova);
  } catch (e) {
    rmSync(provisoria, { force: true });
    throw e;
  }
  return { importado: true, codigo: 'IMPORTADO', origem, registrosNaFila: registros, mensagem: `Configuração e fila importadas de ${origem}. A instalação antiga foi desativada.` };
}
