/**
 * Exporta o conteúdo da fila para CSV (um arquivo por entidade), para o cliente conferir
 * campo a campo no Excel antes da carga real.
 *
 * Formato pensado para Excel em português: separador ";", UTF-8 com BOM, decimal com vírgula.
 * Embalagens saem num arquivo próprio, uma linha por embalagem.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entidade } from '../motor/contrato.js';
import type { Fila } from '../motor/fila/fila.js';

function celula(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (typeof v === 'number') s = String(v).replace('.', ',');
  else if (typeof v === 'boolean') s = v ? 'SIM' : 'NÃO';
  else if (typeof v === 'object') s = JSON.stringify(v);
  // Texto que começa como fórmula não pode ser executado pelo Excel.
  else s = /^[=+\-@\t\r]/.test(String(v)) ? `'${String(v)}` : String(v);
  // Códigos longos só com dígitos (EAN, CNPJ) viram texto no Excel, sem notação científica.
  if (/^\d{11,}$/.test(s)) s = `="${s}"`;
  return /[;"\n\r]/.test(s) && !s.startsWith('="') ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csv(linhas: Record<string, unknown>[]): string {
  const colunas: string[] = [];
  for (const l of linhas) for (const k of Object.keys(l)) if (!colunas.includes(k)) colunas.push(k);
  const corpo = linhas.map((l) => colunas.map((c) => celula(l[c])).join(';'));
  return '﻿' + [colunas.join(';'), ...corpo].join('\r\n') + '\r\n';
}

export const ENTIDADES_CADASTRO: Entidade[] = ['tipo_entrada', 'tipo_saida', 'rota', 'grupo', 'parceiro', 'produto'];

export function exportarCsv(fila: Fila, pasta: string, entidades: Entidade[] = ENTIDADES_CADASTRO): { arquivo: string; linhas: number }[] {
  mkdirSync(pasta, { recursive: true });
  const avisos = new Map<string, string[]>();
  for (const a of fila.listarAvisos()) {
    const k = `${a.entidade}\u0000${a.chave}`;
    avisos.set(k, [...(avisos.get(k) ?? []), a.mensagem]);
  }
  const saida: { arquivo: string; linhas: number }[] = [];
  const embalagens: Record<string, unknown>[] = [];

  for (const e of entidades) {
    const registros = fila.ultimosPayloads(e);
    if (!registros.length) continue;
    const linhas = registros.map(({ estado, payload }) => {
      const { embalagens: embs, ...resto } = payload as Record<string, unknown> & { embalagens?: Record<string, unknown>[] };
      if (Array.isArray(embs)) {
        for (const emb of embs) embalagens.push({ produto_codigo_erp: payload.codigo_erp, ...emb });
      }
      return {
        situacao_fila: estado,
        ...resto,
        ...(Array.isArray(embs) ? { qtd_embalagens: embs.length } : {}),
        avisos: (avisos.get(`${e}\u0000${String(payload.codigo_erp)}`) ?? []).join(' | '),
      };
    });
    const arquivo = join(pasta, `${e}.csv`);
    writeFileSync(arquivo, csv(linhas), 'utf8');
    saida.push({ arquivo, linhas: linhas.length });
  }
  if (embalagens.length) {
    const arquivo = join(pasta, 'embalagem.csv');
    writeFileSync(arquivo, csv(embalagens), 'utf8');
    saida.push({ arquivo, linhas: embalagens.length });
  }
  const todosAvisos = fila.listarAvisos();
  if (todosAvisos.length) {
    const arquivo = join(pasta, 'avisos-saneamento.csv');
    writeFileSync(
      arquivo,
      csv(todosAvisos.map((a) => ({ entidade: a.entidade, codigo_erp: a.chave, aviso: a.codigo, mensagem: a.mensagem, desde: new Date(a.primeiro_em).toLocaleString('pt-BR') }))),
      'utf8',
    );
    saida.push({ arquivo, linhas: todosAvisos.length });
  }
  return saida;
}
