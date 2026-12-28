/**
 * Oracle de verdade com um Winthor fictício: as tabelas nascem da lista do script 01 (a mesma
 * que o consultor confere no cliente) e os dados são inventados.
 */
import oracledb from 'oracledb';
import { lerScript, preencherScript } from '../../winthor/sql.js';

export const ESQUEMA = 'ERPTESTE';
export const FILIAL = '3';
export const SENHA_CONECTOR = 'Senha_Conector#1';

export const CONEXAO = process.env.ORACLE_TESTE ?? '';
export const SENHA_SYSTEM = process.env.ORACLE_TESTE_SENHA ?? '';

/** Separa um script em comandos, sem se confundir com comentário nem com texto entre aspas. */
export function comandos(sql: string): string[] {
  const lista: string[] = [];
  let atual = '';
  let i = 0;
  while (i < sql.length) {
    if (sql.startsWith('/*', i)) { i = sql.indexOf('*/', i) + 2; continue; }
    if (sql.startsWith('--', i)) { const f = sql.indexOf('\n', i); i = f < 0 ? sql.length : f; continue; }
    if (sql[i] === "'" || sql[i] === '"') {
      const f = sql.indexOf(sql[i]!, i + 1);
      atual += sql.slice(i, f + 1);
      i = f + 1;
      continue;
    }
    if (sql[i] === ';') { if (atual.trim()) lista.push(atual.trim()); atual = ''; i++; continue; }
    atual += sql[i++];
  }
  if (atual.trim()) lista.push(atual.trim());
  return lista;
}

const TEXTO = /^(CODFILIAL|CODFAB|CODOPER|NUMERO|NUMEROENT|CODIGO)$/;
function tipo(coluna: string): string {
  if (TEXTO.test(coluna)) return 'VARCHAR2(60)';
  if (/^(DT|DATA$)/.test(coluna)) return 'DATE';
  if (/^(NUM|COD|QT|VL|PESO|TOTPESO|PUNIT|PVENDA|CONDVENDA|MATRICULA|SITUACAONFE|PROTOCOLONFE|ROTA$)/.test(coluna)) return 'NUMBER';
  return 'VARCHAR2(200)';
}

export const script = (nome: Parameters<typeof lerScript>[0]) => preencherScript(lerScript(nome), { esquema: ESQUEMA, filial: FILIAL });

export async function criarWinthorFicticio(): Promise<oracledb.Connection> {
  const c = await oracledb.getConnection({ user: 'system', password: SENHA_SYSTEM, connectString: CONEXAO });
  const tentar = async (sql: string) => { try { await c.execute(sql); } catch { /* não existia */ } };
  await tentar(`DROP USER ${ESQUEMA} CASCADE`);
  await tentar('DROP USER logitrack_conector CASCADE');
  await tentar('DROP PROFILE logitrack_conector_perfil');
  await c.execute(`CREATE USER ${ESQUEMA} IDENTIFIED BY "Senha_Erp#1" QUOTA UNLIMITED ON USERS`);

  const tabelas = new Map<string, string[]>();
  for (const [, t, col] of lerScript('01_precheck_colunas.sql').matchAll(/SELECT '(PC\w+)','(\w+)'/g)) {
    if (!tabelas.has(t!)) tabelas.set(t!, []);
    tabelas.get(t!)!.push(col!);
  }
  for (const [t, cols] of tabelas) await c.execute(`CREATE TABLE ${ESQUEMA}.${t} (${cols.map((x) => `"${x}" ${tipo(x)}`).join(', ')})`);
  return c;
}

/** Aplica o script 02 (views) e o 04 (usuário do conector), como o responsável pelo banco faria. */
export async function aplicarScripts(c: oracledb.Connection): Promise<void> {
  for (const s of comandos(script('02_views_wms_clt.sql'))) await c.execute(s);
  for (const s of comandos(script('04_usuario_conector.sql').replace('TroqueEstaSenha#2026', SENHA_CONECTOR))) {
    if (/^(CREATE|GRANT)/i.test(s)) await c.execute(s);
  }
}

export async function inserir(c: oracledb.Connection, tabela: string, linhas: Record<string, unknown>[]): Promise<void> {
  if (!linhas.length) return;
  const cols = [...new Set(linhas.flatMap((l) => Object.keys(l)))];
  await c.executeMany(
    `INSERT INTO ${ESQUEMA}.${tabela} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `:${i + 1}`).join(', ')})`,
    linhas.map((l) => cols.map((x) => (l[x] === undefined ? null : l[x]))) as oracledb.BindParameters[],
    { bindDefs: cols.map((x) => {
      const v = linhas.map((l) => l[x]).find((y) => y !== undefined && y !== null);
      return v instanceof Date ? { type: oracledb.DATE } : typeof v === 'number' ? { type: oracledb.NUMBER } : { type: oracledb.STRING, maxSize: 200 };
    }) },
  );
}
