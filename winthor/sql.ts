/** Scripts do Oracle: modelos com {{ESQUEMA}} e {{FILIAL}}, preenchidos para cada cliente. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMPACOTADO, pastaPrograma } from '../motor/caminhos.js';

export const SCRIPTS_SQL = [
  '01_precheck_colunas.sql',
  '02_views_wms_clt.sql',
  '03_validacao_cliente.sql',
  '04_usuario_conector.sql',
  '05_conferencia_embalagens.sql',
] as const;

function pastaModelos(): string {
  // Instalado: pasta sql\ ao lado do programa. Desenvolvimento: winthor/sql do repositório.
  const candidatas = EMPACOTADO ? [join(pastaPrograma(), 'sql')] : [join(process.cwd(), 'winthor', 'sql')];
  const achada = candidatas.find((p) => existsSync(join(p, SCRIPTS_SQL[0])));
  if (!achada) throw new Error(`Modelos dos scripts não encontrados em ${candidatas.join(' ou ')}.`);
  return achada;
}

export function lerScript(nome: (typeof SCRIPTS_SQL)[number]): string {
  return readFileSync(join(pastaModelos(), nome), 'utf8');
}

export function preencherScript(modelo: string, v: { esquema: string; filial: string }): string {
  if (!/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(v.esquema)) throw new Error('Esquema do Winthor inválido.');
  if (!/^\d+$/.test(v.filial)) throw new Error('A filial deve ser um número.');
  const sql = modelo.replaceAll('{{ESQUEMA}}', v.esquema.toUpperCase()).replaceAll('{{esquema}}', v.esquema.toLowerCase()).replaceAll('{{FILIAL}}', v.filial);
  const sobra = /\{\{\w+\}\}/.exec(sql);
  if (sobra) throw new Error(`Marcador sem valor no script: ${sobra[0]}`);
  return sql;
}

export function gerarScripts(pasta: string, v: { esquema: string; filial: string }): string[] {
  mkdirSync(pasta, { recursive: true });
  return SCRIPTS_SQL.map((nome) => {
    const destino = join(pasta, nome);
    writeFileSync(destino, preencherScript(lerScript(nome), v), 'utf8');
    return destino;
  });
}
