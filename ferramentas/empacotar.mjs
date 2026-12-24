/**
 * Gera o programa único (não precisa de Node no computador do cliente).
 *   node ferramentas/empacotar.mjs win     -> saida/conector.exe
 *   node ferramentas/empacotar.mjs linux   -> saida/conector-linux (testes)
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const alvo = process.argv[2] ?? 'win';
const alvos = { win: ['node22-win-x64', 'saida/conector.exe', 'win32-x64'], linux: ['node22-linux-x64', 'saida/conector-linux', 'linux-x64'] };
if (!alvos[alvo]) throw new Error(`alvo desconhecido: ${alvo}`);
const [plataforma, destino, binario] = alvos[alvo];
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

mkdirSync('saida', { recursive: true });
await build({
  entryPoints: ['programa/index.ts'], bundle: true, platform: 'node', target: 'node22', format: 'cjs', outfile: 'saida/conector.cjs',
  // O driver do Oracle tem módulo nativo e carrega arquivos em tempo de execução: vai inteiro.
  external: ['oracledb'], legalComments: 'none', banner: { js: "process.removeAllListeners('warning');" },
});
writeFileSync('saida/pacote.json', JSON.stringify({
  name: 'conector', version, bin: 'conector.cjs',
  pkg: {
    assets: [`../node_modules/oracledb/build/Release/*${binario}*`, '../node_modules/oracledb/**/*.js', '../node_modules/oracledb/package.json'],
    scripts: ['../node_modules/oracledb/lib/**/*.js'],
  },
}));
rmSync(destino, { force: true });
// Sem bytecode: o código vai como texto, o que permite gerar o .exe também no Linux.
execFileSync(process.execPath, ['node_modules/@yao-pkg/pkg/lib-es5/bin.js', 'saida/conector.cjs', '--config', 'saida/pacote.json', '--targets', plataforma,
  '--output', destino, '--no-bytecode', '--public', '--public-packages', '*', '--options', 'disable-warning=ExperimentalWarning'], { stdio: 'inherit' });
cpSync('winthor/sql', 'saida/sql', { recursive: true });
console.log(`${destino} ${version}`);
