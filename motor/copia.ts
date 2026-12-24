/**
 * Cópia diária da fila e recuperação quando o arquivo estraga.
 *
 * Restaurar uma cópia de ontem é seguro: o que foi enviado depois dela é lido de novo no
 * Winthor e reenviado, e o WMS reconhece a repetição sem duplicar.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, copyFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PREFIXO_CIFRA, type Cifra } from './cifra.js';
import { ErroVersaoFila, Fila, type OpcoesFila } from './fila/fila.js';
import type { Logger } from './log.js';

const NOME = /^(.+)-(\d{4}-\d{2}-\d{2})\.db$/;

function dia(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** "ok" ou o primeiro problema encontrado. */
export function conferirArquivo(caminho: string): string {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(caminho, { readOnly: true });
    const r = db.prepare('PRAGMA quick_check').get() as Record<string, string>;
    db.prepare(`SELECT COUNT(*) FROM mensagem`).get();
    return String(Object.values(r)[0]);
  } catch (e) {
    return (e as Error).message;
  } finally {
    db?.close();
  }
}

/** O arquivo já tem conteúdo cifrado (precisa da chave que o cifrou). */
export function filaCifrada(caminho: string): boolean {
  if (!existsSync(caminho)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(caminho, { readOnly: true });
    return db.prepare(`SELECT 1 FROM mensagem WHERE substr(payload, 1, ${PREFIXO_CIFRA.length}) = '${PREFIXO_CIFRA}' LIMIT 1`).get() !== undefined;
  } catch {
    return false; // estragada ou de outra versão: quem abre decide
  } finally {
    db?.close();
  }
}

export function listarCopias(pasta: string, prefixo: string): { arquivo: string; dia: string; bytes: number }[] {
  if (!existsSync(pasta)) return [];
  return readdirSync(pasta)
    .map((n) => ({ n, m: NOME.exec(n) }))
    .filter((x) => x.m?.[1] === prefixo)
    .map((x) => ({ arquivo: join(pasta, x.n), dia: x.m![2]!, bytes: statSync(join(pasta, x.n)).size }))
    .sort((a, b) => (a.dia < b.dia ? 1 : -1));
}

function prefixoDe(arquivoFila: string): string {
  return basename(arquivoFila).replace(/\.db$/i, '');
}

/** Copia a fila aberta, confere a cópia e apaga as mais antigas. */
export function copiarFila(fila: Fila, arquivoFila: string, pasta: string, manter: number, agora = Date.now()): string {
  mkdirSync(pasta, { recursive: true });
  const prefixo = prefixoDe(arquivoFila);
  const destino = join(pasta, `${prefixo}-${dia(agora)}.db`);
  const temporario = `${destino}.parcial`;
  rmSync(temporario, { force: true });
  fila.copiarPara(temporario);
  const situacao = conferirArquivo(temporario);
  if (situacao !== 'ok') {
    rmSync(temporario, { force: true });
    throw new Error(`A cópia da fila não passou na conferência: ${situacao}`);
  }
  rmSync(destino, { force: true });
  renameSync(temporario, destino);
  for (const velha of listarCopias(pasta, prefixo).slice(manter)) rmSync(velha.arquivo, { force: true });
  return destino;
}

export interface AberturaFila {
  fila: Fila;
  /** Preenchido quando a fila estava estragada: a cópia usada, ou null se começou vazia. */
  recuperada: { copia: string | null; estragada: string; motivo: string } | null;
}

/**
 * Abre a fila. Se o arquivo estiver corrompido, guarda o estragado para análise e volta com a
 * cópia mais recente que passar na conferência (ou com uma fila nova).
 */
export function abrirFila(arquivo: string, pastaCopias: string, op: OpcoesFila & { cifra?: Cifra }, log: Logger): AberturaFila {
  if (!existsSync(arquivo)) return { fila: new Fila(arquivo, op), recuperada: null };
  let motivo: string;
  try {
    const fila = new Fila(arquivo, op);
    motivo = fila.verificarIntegridade();
    if (motivo === 'ok') return { fila, recuperada: null };
    fila.fechar();
  } catch (e) {
    // Só arquivo estragado é recuperado; versão mais nova, disco cheio ou falta de permissão, não.
    if (e instanceof ErroVersaoFila || !/malformed|not a database|corrupt/i.test((e as Error).message)) throw e;
    motivo = (e as Error).message;
  }
  const marca = new Date().toISOString().replace(/[:.]/g, '-');
  const estragada = join(dirname(arquivo), `${prefixoDe(arquivo)}-estragada-${marca}.db`);
  for (const sufixo of ['', '-wal', '-shm']) if (existsSync(arquivo + sufixo)) renameSync(arquivo + sufixo, estragada + sufixo);
  let copia: string | null = null;
  for (const c of listarCopias(pastaCopias, prefixoDe(arquivo))) {
    if (conferirArquivo(c.arquivo) !== 'ok') continue;
    copyFileSync(c.arquivo, arquivo);
    copia = c.arquivo;
    break;
  }
  log.error('fila.recuperada', { mensagem: copia ? `Fila estragada; restaurada a cópia ${basename(copia)}.` : 'Fila estragada e sem cópia boa; começou uma nova.', detalhe: motivo, estragada });
  return { fila: new Fila(arquivo, op), recuperada: { copia, estragada, motivo } };
}
